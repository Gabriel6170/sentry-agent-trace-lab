import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { initSentry, flushSentry } from "../src/instrument.js";
import { runTriageAgent } from "../src/agent.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

/**
 * Extracts all spans across BOTH transaction items and v2 streamed span items.
 * @sentry/node@10.78.2 extracts gen_ai.* child spans into separate
 * `type: "span"` (application/vnd.sentry.items.span.v2+json) envelope items.
 */
function collectSpansFromEnvelopes(envelopes) {
  const rootTransactions = [];
  const childSpans = [];

  for (const env of envelopes) {
    for (const item of env.items) {
      if (item.header?.type === "transaction" && item.payload) {
        rootTransactions.push(item.payload);
        if (Array.isArray(item.payload.spans)) {
          childSpans.push(...item.payload.spans);
        }
      }
      if (
        item.header?.type === "span" &&
        item.payload &&
        Array.isArray(item.payload.items)
      ) {
        childSpans.push(...item.payload.items);
      }
    }
  }
  return { rootTransactions, childSpans };
}

function getSpanOp(span) {
  return (
    span?.op ??
    span?.attributes?.["sentry.op"]?.value ??
    span?.attributes?.["sentry.op"] ??
    span?.data?.["sentry.op"]
  );
}

function getSpanAttr(span, key) {
  const raw = span?.attributes?.[key] ?? span?.data?.[key];
  if (raw && typeof raw === "object" && "value" in raw) {
    return raw.value;
  }
  return raw;
}

function getSpanStatus(span) {
  return span?.status;
}

test("agent tracing: buggy vs fixed behavior and real @sentry/node spans", async () => {
  const captured = [];
  initSentry({
    // Syntactically valid dummy DSN strictly for offline transport hook testing.
    dsn: "https://00000000000000000000000000000000@o0.ingest.sentry.io/0",
    environment: "test",
    release: "repo-triage-agent@test",
    transportOverride: (envelope) => {
      captured.push(envelope);
    },
  });

  const detConfig = {
    mode: "deterministic",
    system: "local-deterministic-policy",
    model: "deterministic-triage-policy-v1",
  };

  // Run buggy mode first and capture its envelopes.
  const buggy = await runTriageAgent({ mode: "buggy", llmConfig: detConfig });
  await flushSentry(3000);
  const buggyEnvelopes = captured.splice(0, captured.length);

  // Run fixed mode and capture its envelopes.
  const fixed = await runTriageAgent({
    mode: "fixed",
    conversationIdOverride: "conv-test-fixed-001",
    llmConfig: detConfig,
  });
  await flushSentry(3000);
  const fixedEnvelopes = captured.splice(0, captured.length);

  // Behavioral assertions: buggy reproduces >= 3 broken retries and > 3x token bloat.
  assert.ok(
    buggy.brokenToolRetries >= 3,
    `Expected >= 3 broken tool retries in buggy mode, got ${buggy.brokenToolRetries}`
  );
  assert.ok(
    buggy.lockfileBytesInPrompt > 20000,
    `Expected large raw lockfile in buggy prompt, got ${buggy.lockfileBytesInPrompt} bytes`
  );
  assert.ok(
    buggy.totalTokens > fixed.totalTokens * 3,
    `Expected buggy tokens (${buggy.totalTokens}) > 3x fixed tokens (${fixed.totalTokens})`
  );
  assert.equal(buggy.conversationId, null, "Buggy mode must emit no conversation ID");
  assert.equal(buggy.traceIds.length, 2, "Buggy mode should produce 2 traces");
  assert.notEqual(buggy.traceIds[0], buggy.traceIds[1], "Turn 1 & 2 must be separate traces");

  // Behavioral assertions: fixed achieves 0 broken retries, > 65% token reduction, real detections.
  assert.equal(fixed.brokenToolRetries, 0, "Fixed mode must have 0 broken tool retries");
  assert.equal(fixed.toolErrorsTotal, 0, "Fixed mode must have 0 tool errors");
  assert.equal(fixed.lockfileBytesInPrompt, 0, "Fixed mode must strip raw lockfile bytes");
  const reduction = 1 - fixed.totalTokens / buggy.totalTokens;
  assert.ok(
    reduction > 0.65,
    `Expected > 65% token reduction, got ${(reduction * 100).toFixed(1)}%`
  );
  assert.ok(
    fixed.breakingChanges.some(
      (c) => c.before === "user_id" && c.after === "account_id"
    ),
    "Expected OpenAPI diff to detect user_id -> account_id rename"
  );
  assert.ok(
    fixed.breakingChanges.some((c) => c.kind === "removed_required_parameter"),
    "Expected OpenAPI diff to detect removed required parameter"
  );
  assert.ok(
    fixed.advisoryHits.some((a) => a.package === "lodash" && a.id === "GHSA-35jh-r3h4-6jhm"),
    "Expected lodash@4.17.20 advisory hit"
  );
  assert.ok(
    fixed.advisoryHits.some((a) => a.package === "axios"),
    "Expected axios@0.21.1 advisory hit"
  );

  // Span assertions on buggy envelopes.
  const buggyParsed = collectSpansFromEnvelopes(buggyEnvelopes);
  assert.equal(
    buggyParsed.rootTransactions.length,
    2,
    `Expected 2 root invoke_agent transactions in buggy mode, got ${buggyParsed.rootTransactions.length}`
  );
  for (const tx of buggyParsed.rootTransactions) {
    assert.equal(tx.contexts?.trace?.op, "gen_ai.invoke_agent");
    assert.equal(
      tx.contexts?.trace?.data?.["gen_ai.conversation.id"],
      undefined,
      "Buggy mode root transaction must NOT carry gen_ai.conversation.id"
    );
  }
  const buggyChatSpans = buggyParsed.childSpans.filter((s) => getSpanOp(s) === "gen_ai.chat");
  const buggyToolSpans = buggyParsed.childSpans.filter(
    (s) => getSpanOp(s) === "gen_ai.execute_tool"
  );
  const buggyErrTools = buggyToolSpans.filter(
    (s) => getSpanStatus(s) === "error" || getSpanStatus(s) === "internal_error"
  );
  assert.ok(buggyChatSpans.length >= 2, "Expected gen_ai.chat spans in buggy mode");
  assert.ok(
    buggyErrTools.length >= 3,
    `Expected >= 3 errored gen_ai.execute_tool spans in buggy mode, got ${buggyErrTools.length}`
  );
  for (const s of [...buggyChatSpans, ...buggyToolSpans]) {
    assert.equal(
      getSpanAttr(s, "gen_ai.conversation.id"),
      undefined,
      "Buggy mode child spans must NOT carry gen_ai.conversation.id"
    );
  }

  // Span assertions on fixed envelopes.
  const fixedParsed = collectSpansFromEnvelopes(fixedEnvelopes);
  assert.equal(
    fixedParsed.rootTransactions.length,
    2,
    `Expected 2 root invoke_agent transactions in fixed mode, got ${fixedParsed.rootTransactions.length}`
  );
  for (const tx of fixedParsed.rootTransactions) {
    assert.equal(tx.contexts?.trace?.op, "gen_ai.invoke_agent");
    assert.equal(
      tx.contexts?.trace?.data?.["gen_ai.conversation.id"],
      "conv-test-fixed-001",
      "Fixed mode root transactions must share gen_ai.conversation.id"
    );
  }
  const fixedChatSpans = fixedParsed.childSpans.filter((s) => getSpanOp(s) === "gen_ai.chat");
  const fixedToolSpans = fixedParsed.childSpans.filter(
    (s) => getSpanOp(s) === "gen_ai.execute_tool"
  );
  assert.ok(fixedChatSpans.length >= 2, "Expected gen_ai.chat spans in fixed mode");
  assert.equal(fixedToolSpans.length, 3, "Expected 3 clean gen_ai.execute_tool spans in fixed mode");
  for (const s of [...fixedChatSpans, ...fixedToolSpans]) {
    assert.equal(
      getSpanAttr(s, "gen_ai.conversation.id"),
      "conv-test-fixed-001",
      "Fixed mode child spans must share gen_ai.conversation.id"
    );
  }
  assert.ok(
    fixedChatSpans.every((s) => Number(getSpanAttr(s, "gen_ai.usage.total_tokens")) > 0),
    "Every gen_ai.chat span must record positive gen_ai.usage.total_tokens"
  );
});

test("live CLI fails fast with exit code 1 when SENTRY_DSN is missing", () => {
  // Set explicit empty string so loadDotEnv() does not pull a real DSN from local .env.
  const cleanEnv = { ...process.env, SENTRY_DSN: "", LLM_MODE: "deterministic" };

  const tsxBin = path.join(PROJECT_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
  const result = spawnSync(
    process.execPath,
    [tsxBin, "src/cli.ts", "--mode", "buggy"],
    {
      cwd: PROJECT_ROOT,
      env: cleanEnv,
      encoding: "utf8",
    }
  );

  assert.equal(result.status, 1, `Expected exit code 1, got ${result.status}`);
  assert.match(
    result.stderr,
    /SENTRY_DSN is not set/,
    `Expected clear SENTRY_DSN setup error, got stderr: ${result.stderr}`
  );
});

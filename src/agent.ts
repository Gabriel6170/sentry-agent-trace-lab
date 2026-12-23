import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import * as Sentry from "@sentry/node";
import {
  checkDependencyAdvisories,
  readRepoDiff,
  validateSchemaCompat,
  type AdvisoryFinding,
  type BreakingChange,
} from "./tools.js";
import {
  resolveLlmConfig,
  runChatCompletion,
  type ChatMessage,
  type LlmConfig,
} from "./llmClient.js";

export type AgentMode = "buggy" | "fixed";

export interface TurnMetrics {
  turn: number;
  prompt: string;
  traceId: string;
  conversationId: string | null;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  toolCalls: number;
  toolErrors: number;
  summary: string;
}

export interface AgentRunReport {
  mode: AgentMode;
  llmMode: LlmConfig["mode"];
  model: string;
  system: LlmConfig["system"];
  conversationId: string | null;
  traceIds: string[];
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  lockfileBytesInPrompt: number;
  brokenToolRetries: number;
  toolCallsTotal: number;
  toolErrorsTotal: number;
  breakingChanges: BreakingChange[];
  advisoryHits: AdvisoryFinding[];
  rollbackPlan: string;
  turns: TurnMetrics[];
  timestamp: string;
}

const AGENT_NAME = "repo-triage-agent";
const SPAN_STATUS_OK = 1;
const SPAN_STATUS_ERROR = 2;
const BUGGY_ADVISORY_RETRIES = 4;

const SYSTEM_PROMPT = [
  "You are RepoTriageAgent, a release and breaking-change triage assistant.",
  "Inspect the PR diff, dependency advisories, and OpenAPI schema diff.",
  "Be concise, factual, and cite exact routes, renamed fields, and advisory IDs.",
].join(" ");

function truncateForSpan(value: string, maxChars = 1800): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}... [truncated ${value.length - maxChars} chars]`;
}

function conversationAttrs(conversationId: string | null): Record<string, string> {
  return conversationId ? { "gen_ai.conversation.id": conversationId } : {};
}

async function tracedChat(params: {
  label: string;
  messages: ChatMessage[];
  deterministicReply: string;
  llmConfig: LlmConfig;
  conversationId: string | null;
}) {
  const { label, messages, deterministicReply, llmConfig, conversationId } = params;
  return Sentry.startSpan(
    {
      name: `chat ${llmConfig.model}`,
      op: "gen_ai.chat",
      attributes: {
        "gen_ai.operation.name": "chat",
        "gen_ai.agent.name": AGENT_NAME,
        "gen_ai.system": llmConfig.system,
        "gen_ai.request.model": llmConfig.model,
        "gen_ai.input.messages": truncateForSpan(JSON.stringify(messages)),
        "triage.step": label,
        ...conversationAttrs(conversationId),
      },
    },
    async (span) => {
      const result = await runChatCompletion(messages, deterministicReply, llmConfig);
      span.setAttributes({
        "gen_ai.response.model": result.model,
        "gen_ai.usage.input_tokens": result.inputTokens,
        "gen_ai.usage.output_tokens": result.outputTokens,
        "gen_ai.usage.total_tokens": result.totalTokens,
        "gen_ai.response.finish_reasons": JSON.stringify([result.finishReason]),
        "gen_ai.output.messages": truncateForSpan(
          JSON.stringify([{ role: "assistant", content: result.content }])
        ),
        "triage.llm_mode": result.llmMode,
      });
      span.setStatus({ code: SPAN_STATUS_OK });
      return result;
    }
  );
}

async function tracedTool<T>(params: {
  toolName: string;
  args: unknown;
  conversationId: string | null;
  execute: () => T;
}): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  const { toolName, args, conversationId, execute } = params;
  const serializedArgs = JSON.stringify(args);
  return Sentry.startSpan(
    {
      name: `execute_tool ${toolName}`,
      op: "gen_ai.execute_tool",
      attributes: {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.agent.name": AGENT_NAME,
        "gen_ai.tool.name": toolName,
        "gen_ai.tool.type": "function",
        // Emit @sentry/core canonical input attr + @sentry/conventions semconv attr.
        "gen_ai.tool.input": truncateForSpan(serializedArgs),
        "gen_ai.tool.call.arguments": truncateForSpan(serializedArgs),
        ...conversationAttrs(conversationId),
      },
    },
    async (span) => {
      try {
        const value = execute();
        const serializedOut = JSON.stringify(value);
        span.setAttributes({
          "gen_ai.tool.output": truncateForSpan(serializedOut),
          "gen_ai.tool.call.result": truncateForSpan(serializedOut),
        });
        span.setStatus({ code: SPAN_STATUS_OK });
        return { ok: true as const, value };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        span.setAttributes({
          "error.type": err instanceof Error ? err.name : "Error",
          "sentry.status.message": message,
          "gen_ai.tool.output": JSON.stringify({ error: message }),
          "gen_ai.tool.call.result": JSON.stringify({ error: message }),
        });
        span.setStatus({ code: SPAN_STATUS_ERROR, message });
        return { ok: false as const, error: message };
      }
    }
  );
}

function formatBreakingSummary(changes: BreakingChange[]): string {
  if (changes.length === 0) return "No OpenAPI breaking changes detected.";
  return changes.map((c) => `- [${c.kind}] ${c.location}: ${c.detail}`).join("\n");
}

function formatAdvisorySummary(advisories: AdvisoryFinding[]): string {
  if (advisories.length === 0) return "No known dependency advisories returned.";
  return advisories
    .map((a) => `- ${a.package}@${a.version} (${a.id}, ${a.severity}): patch in >= ${a.patchedIn}`)
    .join("\n");
}

export interface RunAgentOptions {
  mode: AgentMode;
  conversationIdOverride?: string;
  llmConfig?: LlmConfig;
}

export async function runTriageAgent(options: RunAgentOptions): Promise<AgentRunReport> {
  const { mode } = options;
  const llmConfig = options.llmConfig ?? resolveLlmConfig();
  const runStart = performance.now();

  const conversationId =
    mode === "fixed"
      ? options.conversationIdOverride ??
        `repo-triage-${crypto.randomBytes(6).toString("hex")}`
      : null;

  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalTokens = 0;
  let toolCallsTotal = 0;
  let toolErrorsTotal = 0;
  let brokenToolRetries = 0;
  let lockfileBytesInPrompt = 0;
  let breakingChanges: BreakingChange[] = [];
  let advisoryHits: AdvisoryFinding[] = [];
  let turn1Summary = "";
  let rollbackPlan = "";
  let actualModel = llmConfig.model;

  const turns: TurnMetrics[] = [];

  // ---------------------------------------------------------------------------
  // Turn 1: Audit release PR risk
  // ---------------------------------------------------------------------------
  const turn1Prompt = "Audit release PR risk";
  const turn1Metrics = await Sentry.withIsolationScope(async () => {
    Sentry.setConversationId(conversationId);
    const tStart = performance.now();
    let tIn = 0;
    let tOut = 0;
    let tTot = 0;
    let tTools = 0;
    let tErrors = 0;

    return Sentry.startSpan(
      {
        name: `invoke_agent ${AGENT_NAME}`,
        op: "gen_ai.invoke_agent",
        forceTransaction: true,
        attributes: {
          "gen_ai.operation.name": "invoke_agent",
          "gen_ai.agent.name": AGENT_NAME,
          "gen_ai.system": llmConfig.system,
          "gen_ai.request.model": llmConfig.model,
          "triage.mode": mode,
          "triage.turn": 1,
          ...conversationAttrs(conversationId),
        },
      },
      async (rootSpan) => {
        const traceId = Sentry.spanToJSON(rootSpan).trace_id;

        // Step 1: read_repo_diff
        tTools += 1;
        const diffRes = await tracedTool({
          toolName: "read_repo_diff",
          args: mode === "buggy" ? { mode: "buggy", includeLockfile: true } : { mode: "fixed" },
          conversationId,
          execute: () => readRepoDiff({ mode }),
        });
        if (!diffRes.ok) {
          tErrors += 1;
          throw new Error(`read_repo_diff failed unexpectedly: ${diffRes.error}`);
        }
        const diffData = diffRes.value;
        lockfileBytesInPrompt = diffData.lockfileBytesIncluded;

        const diffContext =
          mode === "buggy"
            ? `PR diff:\n${diffData.patch}\n\nRaw package-lock.json:\n${diffData.lockfileExcerptRaw ?? ""}`
            : `Changed files: ${diffData.changedFiles.join(", ")}\n${diffData.trimmedNotice}\nDirect dependencies: ${diffData.directDependencies.map((d) => d.spec).join(", ")}\n\nPR diff (code hunks only):\n${diffData.patch}`;

        // Step 2: check_dependency_advisories
        if (mode === "buggy") {
          // Malformed payload triggers strict validator errors swallowed inside a 4x retry loop.
          const malformedArgs = { pkg: "lodash@4.17.20, axios@0.21.1" };
          for (let attempt = 1; attempt <= BUGGY_ADVISORY_RETRIES; attempt += 1) {
            tTools += 1;
            const advRes = await tracedTool({
              toolName: "check_dependency_advisories",
              args: malformedArgs,
              conversationId,
              execute: () => checkDependencyAdvisories(malformedArgs),
            });
            if (!advRes.ok) {
              tErrors += 1;
              brokenToolRetries += 1;
              const retryChat = await tracedChat({
                label: `advisory_retry_${attempt}`,
                messages: [
                  { role: "system", content: SYSTEM_PROMPT },
                  {
                    role: "user",
                    content: `${turn1Prompt}\n\n${diffContext}\n\nPrevious tool call returned error: ${advRes.error}. Retrying attempt ${attempt}/${BUGGY_ADVISORY_RETRIES}.`,
                  },
                ],
                deterministicReply: `Retry ${attempt}: check_dependency_advisories returned "${advRes.error}"; re-issuing tool call.`,
                llmConfig,
                conversationId,
              });
              tIn += retryChat.inputTokens;
              tOut += retryChat.outputTokens;
              tTot += retryChat.totalTokens;
              actualModel = retryChat.model;
            }
          }
        } else {
          const validArgs = {
            packages: diffData.directDependencies.map((d) => d.spec),
          };
          tTools += 1;
          const advRes = await tracedTool({
            toolName: "check_dependency_advisories",
            args: validArgs,
            conversationId,
            execute: () => checkDependencyAdvisories(validArgs),
          });
          if (!advRes.ok) {
            tErrors += 1;
            throw new Error(`check_dependency_advisories failed in fixed mode: ${advRes.error}`);
          }
          advisoryHits = advRes.value.advisories;
        }

        // Step 3: validate_schema_compat
        tTools += 1;
        const schemaRes = await tracedTool({
          toolName: "validate_schema_compat",
          args: { baseSpec: "fixtures/openapi-v1.json", headSpec: "fixtures/openapi-v2.json" },
          conversationId,
          execute: () => validateSchemaCompat(),
        });
        if (!schemaRes.ok) {
          tErrors += 1;
          throw new Error(`validate_schema_compat failed: ${schemaRes.error}`);
        }
        breakingChanges = schemaRes.value.breakingChanges;

        // Final Turn 1 synthesis chat
        const deterministicAudit = [
          `Release Risk Audit (${mode} mode):`,
          `OpenAPI ${schemaRes.value.baseVersion} -> ${schemaRes.value.headVersion} compatible=${schemaRes.value.compatible}`,
          formatBreakingSummary(breakingChanges),
          advisoryHits.length > 0
            ? `Advisory hits:\n${formatAdvisorySummary(advisoryHits)}`
            : "Advisory hits: NONE (lookup failed after retries).",
        ].join("\n");

        const auditChat = await tracedChat({
          label: "turn1_audit_synthesis",
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            {
              role: "user",
              content: `${turn1Prompt}\n\n${diffContext}\n\nOpenAPI diff:\n${formatBreakingSummary(breakingChanges)}\n\nAdvisories:\n${formatAdvisorySummary(advisoryHits)}`,
            },
          ],
          deterministicReply: deterministicAudit,
          llmConfig,
          conversationId,
        });
        tIn += auditChat.inputTokens;
        tOut += auditChat.outputTokens;
        tTot += auditChat.totalTokens;
        actualModel = auditChat.model;
        turn1Summary = auditChat.content;

        rootSpan.setAttributes({
          "triage.total_tokens": tTot,
          "triage.tool_errors": tErrors,
          "triage.breaking_changes": breakingChanges.length,
          "triage.advisory_hits": advisoryHits.length,
        });
        rootSpan.setStatus({ code: SPAN_STATUS_OK });

        return {
          turn: 1,
          prompt: turn1Prompt,
          traceId,
          conversationId,
          latencyMs: Math.max(1, Math.round(performance.now() - tStart)),
          inputTokens: tIn,
          outputTokens: tOut,
          totalTokens: tTot,
          toolCalls: tTools,
          toolErrors: tErrors,
          summary: turn1Summary,
        };
      }
    );
  });

  turns.push(turn1Metrics);
  totalInputTokens += turn1Metrics.inputTokens;
  totalOutputTokens += turn1Metrics.outputTokens;
  totalTokens += turn1Metrics.totalTokens;
  toolCallsTotal += turn1Metrics.toolCalls;
  toolErrorsTotal += turn1Metrics.toolErrors;

  // ---------------------------------------------------------------------------
  // Turn 2: Generate rollback plan for breaking route
  // ---------------------------------------------------------------------------
  const turn2Prompt = "Generate rollback plan for breaking route";
  const turn2Metrics = await Sentry.withIsolationScope(async () => {
    Sentry.setConversationId(conversationId);
    const tStart = performance.now();

    return Sentry.startSpan(
      {
        name: `invoke_agent ${AGENT_NAME}`,
        op: "gen_ai.invoke_agent",
        forceTransaction: true,
        attributes: {
          "gen_ai.operation.name": "invoke_agent",
          "gen_ai.agent.name": AGENT_NAME,
          "gen_ai.system": llmConfig.system,
          "gen_ai.request.model": llmConfig.model,
          "triage.mode": mode,
          "triage.turn": 2,
          ...conversationAttrs(conversationId),
        },
      },
      async (rootSpan) => {
        const traceId = Sentry.spanToJSON(rootSpan).trace_id;

        const deterministicPlan = [
          "Rollback Plan for /v1/orders:",
          "1. Revert src/routes/orders.ts and src/types/order.ts to restore user_id alongside account_id (dual-write window).",
          "2. Restore required header checks (x-tenant-id on GET /v1/orders, idempotency-key on POST /v1/orders) behind compatibility middleware.",
          advisoryHits.length > 0
            ? `3. Pin patched dependencies: ${advisoryHits.map((a) => `${a.package}>=${a.patchedIn}`).join(", ")}.`
            : "3. Dependency advisory status unknown (prior lookup failed); block release until advisory check passes.",
          "4. Re-run OpenAPI compatibility diff before re-deploying v2.0.0.",
        ].join("\n");

        const planChat = await tracedChat({
          label: "turn2_rollback_plan",
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            {
              role: "user",
              content:
                mode === "fixed"
                  ? `${turn2Prompt}\n\nPrior audit:\n${turn1Summary}`
                  : `${turn2Prompt}\n\nRoute: /v1/orders`,
            },
          ],
          deterministicReply: deterministicPlan,
          llmConfig,
          conversationId,
        });

        rollbackPlan = planChat.content;
        actualModel = planChat.model;
        rootSpan.setAttributes({
          "triage.total_tokens": planChat.totalTokens,
          "triage.tool_errors": 0,
        });
        rootSpan.setStatus({ code: SPAN_STATUS_OK });

        return {
          turn: 2,
          prompt: turn2Prompt,
          traceId,
          conversationId,
          latencyMs: Math.max(1, Math.round(performance.now() - tStart)),
          inputTokens: planChat.inputTokens,
          outputTokens: planChat.outputTokens,
          totalTokens: planChat.totalTokens,
          toolCalls: 0,
          toolErrors: 0,
          summary: rollbackPlan,
        };
      }
    );
  });

  turns.push(turn2Metrics);
  totalInputTokens += turn2Metrics.inputTokens;
  totalOutputTokens += turn2Metrics.outputTokens;
  totalTokens += turn2Metrics.totalTokens;

  return {
    mode,
    llmMode: llmConfig.mode,
    model: actualModel,
    system: llmConfig.system,
    conversationId,
    traceIds: turns.map((t) => t.traceId),
    latencyMs: Math.max(1, Math.round(performance.now() - runStart)),
    inputTokens: totalInputTokens,
    outputTokens: totalOutputTokens,
    totalTokens,
    lockfileBytesInPrompt,
    brokenToolRetries,
    toolCallsTotal,
    toolErrorsTotal,
    breakingChanges,
    advisoryHits,
    rollbackPlan,
    turns,
    timestamp: new Date().toISOString(),
  };
}

import fs from "node:fs";
import path from "node:path";
import { loadDotEnv } from "./env.js";
import {
  MISSING_DSN_MESSAGE,
  closeSentry,
  flushSentry,
  initSentry,
} from "./instrument.js";
import { runTriageAgent, type AgentMode, type AgentRunReport } from "./agent.js";

function parseArgs(argv: string[]): { mode: AgentMode; dryRun: boolean } {
  let mode: AgentMode | undefined;
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--mode" && argv[i + 1]) {
      const val = argv[i + 1];
      if (val !== "buggy" && val !== "fixed") {
        throw new Error(`Invalid --mode "${val}". Expected "buggy" or "fixed".`);
      }
      mode = val;
      i += 1;
    } else if (arg.startsWith("--mode=")) {
      const val = arg.slice("--mode=".length);
      if (val !== "buggy" && val !== "fixed") {
        throw new Error(`Invalid --mode "${val}". Expected "buggy" or "fixed".`);
      }
      mode = val;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (!mode) {
    throw new Error('Missing required flag: --mode buggy|fixed');
  }
  return { mode, dryRun };
}

interface TraceMetricsFile {
  updatedAt: string;
  runs: Partial<Record<AgentMode, AgentRunReport>>;
}

function writeMetricsArtifact(report: AgentRunReport): string {
  const artifactsDir = path.resolve(process.cwd(), "artifacts");
  fs.mkdirSync(artifactsDir, { recursive: true });
  const filePath = path.join(artifactsDir, "trace_metrics.json");

  let existing: TraceMetricsFile = { updatedAt: report.timestamp, runs: {} };
  if (fs.existsSync(filePath)) {
    try {
      existing = JSON.parse(fs.readFileSync(filePath, "utf8")) as TraceMetricsFile;
    } catch {
      existing = { updatedAt: report.timestamp, runs: {} };
    }
  }

  existing.updatedAt = report.timestamp;
  existing.runs = { ...existing.runs, [report.mode]: report };
  fs.writeFileSync(filePath, JSON.stringify(existing, null, 2) + "\n", "utf8");
  return filePath;
}

async function main(): Promise<void> {
  loadDotEnv();
  const { mode, dryRun } = parseArgs(process.argv.slice(2));

  if (!dryRun) {
    if (!process.env.SENTRY_DSN?.trim()) {
      console.error(MISSING_DSN_MESSAGE);
      process.exit(1);
    }
    initSentry({ requireDsn: true });
  }

  const report = await runTriageAgent({ mode });

  let flushed = false;
  if (!dryRun) {
    flushed = await flushSentry(5000);
    await closeSentry(5000);
  }

  const metricsPath = writeMetricsArtifact(report);

  console.log(`RepoTriageAgent run complete (${dryRun ? "DRY-RUN — not uploaded" : "LIVE Sentry"})`);
  console.log(`  mode:               ${report.mode}`);
  console.log(`  llm_mode:           ${report.llmMode}`);
  console.log(`  model:              ${report.model}`);
  console.log(`  conversation_id:    ${report.conversationId ?? "(none — disconnected traces)"}`);
  console.log(`  trace_ids:          ${report.traceIds.join(", ")}`);
  console.log(`  latency_ms:         ${report.latencyMs}`);
  console.log(`  broken_retries:     ${report.brokenToolRetries}`);
  console.log(`  tool_errors_total:  ${report.toolErrorsTotal}`);
  console.log(`  input_tokens:       ${report.inputTokens}`);
  console.log(`  output_tokens:      ${report.outputTokens}`);
  console.log(`  total_tokens:       ${report.totalTokens}`);
  console.log(`  lockfile_bytes:     ${report.lockfileBytesInPrompt}`);
  console.log(`  breaking_changes:   ${report.breakingChanges.length}`);
  console.log(`  advisory_hits:      ${report.advisoryHits.length}`);
  if (!dryRun) {
    console.log(`  sentry_flushed:     ${flushed}`);
  }
  console.log(`  metrics_file:       ${metricsPath}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});

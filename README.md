# sentry-agent-trace-lab

`RepoTriageAgent` is a TypeScript/Node.js release and breaking-change triage agent instrumented with real `@sentry/node` (`10.78.2`) AI Agent Monitoring (`gen_ai.invoke_agent`, `gen_ai.chat`, `gen_ai.execute_tool`, and `gen_ai.conversation.id`).

## What It Demonstrates

Two modes run the exact same two-turn workflow (`Audit release PR risk` -> `Generate rollback plan for breaking route`) against local fixtures in `fixtures/`:

| Mode | Behavior |
|---|---|
| `buggy` | Appends raw `package-lock-excerpt.json` (~44 KB) into prompts, calls `check_dependency_advisories` with malformed `{ pkg: "..." }` triggering a 4x silent retry loop recorded as error `gen_ai.execute_tool` spans, and emits disconnected traces with no `gen_ai.conversation.id`. |
| `fixed` | Strips lockfile noise and extracts direct dependencies, passes valid `{ packages: string[] }` on the first call (0 retries), detects real advisory hits (`lodash@4.17.20`, `axios@0.21.1`) and OpenAPI breaking changes (`user_id` -> `account_id`, removed required headers), and links both turns into one Sentry Conversation via `Sentry.setConversationId()` + `gen_ai.conversation.id`. |

## Setup

Requires Node.js >= 22.

```bash
git clone https://github.com/Gabriel6170/sentry-agent-trace-lab.git
cd sentry-agent-trace-lab
npm install
cp .env.example .env
```

Set `SENTRY_DSN` in `.env` (required for live tracing). Optionally set `GEMINI_API_KEY` (default `gemini-3.5-flash-lite`) or `OPENAI_API_KEY` (default `gpt-4o-mini`) to enable live LLM inference; otherwise the CLI runs the transparent local deterministic policy engine (`llm_mode: deterministic`) while still emitting genuine `@sentry/node` spans.

## Commands

```bash
# Type check
npm run typecheck

# Offline unit tests (verifies real @sentry/node spans via transport hook + missing-DSN guard)
npm test

# Live Sentry traces (fail fast with exit code 1 if SENTRY_DSN is missing)
npm run trace:buggy
npm run trace:fixed
```

Each run writes metrics (mode, `llm_mode`, Trace IDs, Conversation ID, latency, retry count, token counts) to `artifacts/trace_metrics.json`.

## SDK Notes

Verified SDK quirks and attribute differences discovered in `@sentry/node@10.78.2` are documented in [`artifacts/sdk_gotchas.md`](artifacts/sdk_gotchas.md).

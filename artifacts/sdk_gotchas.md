# @sentry/node SDK Verification & Gotchas

Verified directly against the installed packages inside `node_modules/` before writing instrumentation code.

- **Installed versions:** `@sentry/node@10.78.2`, `@sentry/core@10.78.2`, `@sentry/conventions` (transitive), `@google/genai@3.12.0`.
- **Verified runtime:** Node `v22.14.0`, npm `10.9.2`, TypeScript `^5.7.0`, `tsx` `^4.19.0`.

## Gotchas & Docs-vs-SDK Differences Found

1. **`gen_ai.tool.arguments` is not in the installed SDK attribute definitions.**
   - `@sentry/core/build/types/tracing/ai/gen-ai-attributes.d.ts` exports `GEN_AI_TOOL_INPUT_ATTRIBUTE = "gen_ai.tool.input"` and `GEN_AI_TOOL_OUTPUT_ATTRIBUTE = "gen_ai.tool.output"`.
   - `@sentry/conventions/dist/attributes.d.ts` exports `GEN_AI_TOOL_CALL_ARGUMENTS = "gen_ai.tool.call.arguments"` (aliasing `gen_ai.tool.input`) and `GEN_AI_TOOL_CALL_RESULT = "gen_ai.tool.call.result"` (aliasing `gen_ai.tool.output`).
   - There is no `gen_ai.tool.arguments` constant. This repo emits `gen_ai.tool.input` and `gen_ai.tool.output` (from `@sentry/core`) alongside `gen_ai.tool.call.arguments` and `gen_ai.tool.call.result` (from `@sentry/conventions`) so both OTel semconv queries and Sentry's GenAI UI match.

2. **Token usage attribute names migrated away from `prompt_tokens` / `completion_tokens`.**
   - In `@sentry/conventions/dist/attributes.d.ts`, `gen_ai.usage.prompt_tokens` and `gen_ai.usage.completion_tokens` are explicitly marked `@deprecated`.
   - Canonical names are `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, and `gen_ai.usage.total_tokens`.

3. **Default `conversationIdIntegration()` silently filters which spans receive `gen_ai.conversation.id`.**
   - `@sentry/node-core/build/esm/sdk/index.js` enables `conversationIdIntegration()` by default.
   - In `@sentry/core/build/esm/integrations/conversationId.js`, the `spanStart` hook only attaches `gen_ai.conversation.id` if `op?.startsWith("gen_ai.") || attributes["ai.operationId"] || name?.startsWith("ai.")`. Plain custom spans without a `gen_ai.*` op prefix do not get it automatically.

4. **`Sentry.setConversationId()` writes to the isolation scope, not the current scope.**
   - In `@sentry/core/build/esm/exports.js`: `setConversationId(id)` calls `getIsolationScope().setConversationId(id)`.
   - Without wrapping turns in `Sentry.withIsolationScope()`, a conversation ID set in one run or turn leaks into subsequent turns in the same process. Our agent wraps every turn in `Sentry.withIsolationScope()` and explicitly clears it with `Sentry.setConversationId(null)` in `buggy` mode.

5. **GenAI spans are automatically extracted out of `transaction` items into v2 streamed span envelope items.**
   - In `@sentry/core/build/esm/tracing/sentrySpan.js` (`hasGenAiSpans`) and `@sentry/core/build/esm/tracing/spans/extractGenAiSpans.js`: any transaction containing child spans with `op.startsWith("gen_ai.")` has those child spans stripped from `transaction.spans` and emitted in a separate envelope item with `type: "span"` and `content_type: "application/vnd.sentry.items.span.v2+json"` (unless `streamGenAiSpans: false`).
   - Implication for unit tests and envelope inspection: asserting only on `transaction.spans` will miss `gen_ai.chat` and `gen_ai.execute_tool` spans! You must parse both `type: "transaction"` and `type: "span"` (v2) items from the envelope.

6. **Streamed v2 span statuses flatten error messages into `sentry.status.message`.**
   - Noted directly in `@sentry/core/build/types/semanticAttributes.d.ts`: streamed v2 span statuses are reduced to `ok`/`error`, so human-readable error text from `span.setStatus({ code: 2, message })` is preserved in the `sentry.status.message` attribute instead of being dropped.

7. **OpenAI helper sets `gen_ai.conversation.id` to `response.id` when auto-instrumenting.**
   - In `@sentry/core/build/esm/tracing/openai/utils.js`, line 22 sets `GEN_AI_CONVERSATION_ID_ATTRIBUTE = response.id` from the API response object. When tracing multi-turn conversations manually, setting your own stable conversation ID via `Sentry.setConversationId()` + explicit span attribute guarantees Turn 1 and Turn 2 stay linked in Sentry.

8. **Span status error code is numeric (`2`), matching OpenTelemetry.**
   - In `@sentry/core/build/esm/tracing/spanstatus.js`: `SPAN_STATUS_UNSET = 0`, `SPAN_STATUS_OK = 1`, `SPAN_STATUS_ERROR = 2`. Calling `span.setStatus({ code: 2, message })` cleanly marks tool retries as errored spans.

9. **Auto LLM SDK integrations are enabled by default — and `Google_GenAI` has an underscore.**
   - `@sentry/node/build/esm/integrations/tracing/index.js` auto-registers both `openAIIntegration()` and `googleGenAIIntegration()` inside `getAutoPerformanceIntegrations()`.
   - Calling `new GoogleGenAI()` inside a manual `Sentry.startSpan({ op: "gen_ai.chat" })` produces duplicate child spans unless you filter out the auto-integration.
   - Exact integration names in `@sentry/core@10.78.2` are `"Google_GenAI"` (with an underscore, NOT `"GoogleGenAI"`) and `"OpenAI"`. Our `src/instrument.ts` filters both out so every `gen_ai.chat` span is recorded once.

10. **`@google/genai@3.12.0` with an `AQ.`-prefixed key authenticates with `vertexai: false`, not `vertexai: true`.**
    - Probed directly against the live API:
      - `new GoogleGenAI({ apiKey })` (`vertexai: false`) authenticated cleanly (returned HTTP 404 only because the requested model was unavailable to new keys; succeeded with `gemini-3.5-flash-lite` in 750ms).
      - `new GoogleGenAI({ vertexai: true, apiKey })` failed with HTTP 403 (`Agent Platform API has not been used in project ... or it is disabled`).
    - Our `src/llmClient.ts` defaults to `vertexai: false` and gates `vertexai: true` behind an explicit `GEMINI_VERTEXAI=true` opt-in.

11. **`gemini-2.5-flash` and `gemini-2.5-flash-lite` return HTTP 404 for new keys.**
    - Live probe results on `@google/genai@3.12.0`:
      - `gemini-2.5-flash` -> HTTP 404 (`"no longer available to new users. Please update your code to use models/gemini-3.5-flash-lite"`).
      - `gemini-2.5-flash-lite` -> HTTP 404 (same deprecation message).
      - `gemini-3-flash-preview` -> HTTP 404 (`not found for API version v1`).
      - `gemini-3.5-flash-lite` -> HTTP 200 OK (750ms, returned real `usageMetadata`).
    - `src/llmClient.ts` defaults to `gemini-3.5-flash-lite` and retries with `gemini-3.5-flash-lite` (logging a warning) if a configured model returns that HTTP 404 unavailability error.

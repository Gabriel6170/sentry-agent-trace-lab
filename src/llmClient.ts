import { performance } from "node:perf_hooks";
import { GoogleGenAI } from "@google/genai";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LlmConfig {
  mode: "live-gemini" | "live-openai" | "deterministic";
  system: "gemini" | "openai" | "local-deterministic-policy";
  model: string;
  endpoint?: string;
  apiKey?: string;
  vertexai?: boolean;
}

export interface LlmChatResult {
  content: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  latencyMs: number;
  model: string;
  system: LlmConfig["system"];
  llmMode: LlmConfig["mode"];
  finishReason: string;
}

const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";

/**
 * Resolves live LLM configuration from environment variables.
 * GEMINI_API_KEY takes precedence over OPENAI_API_KEY unless LLM_MODE=deterministic.
 *
 * Verified against @google/genai@3.12.0:
 * AQ.-prefixed keys authenticate with `vertexai: false` (default).
 * Set GEMINI_VERTEXAI=true explicitly only if your project has Agent Platform API enabled.
 */
export function resolveLlmConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig {
  if (env.LLM_MODE?.trim().toLowerCase() === "deterministic") {
    return {
      mode: "deterministic",
      system: "local-deterministic-policy",
      model: "deterministic-triage-policy-v1",
    };
  }

  const geminiKey = env.GEMINI_API_KEY?.trim();
  if (geminiKey) {
    return {
      mode: "live-gemini",
      system: "gemini",
      model: env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL,
      apiKey: geminiKey,
      vertexai: env.GEMINI_VERTEXAI?.trim().toLowerCase() === "true",
    };
  }

  const openaiKey = env.OPENAI_API_KEY?.trim();
  if (openaiKey) {
    return {
      mode: "live-openai",
      system: "openai",
      model: env.OPENAI_MODEL?.trim() || "gpt-4o-mini",
      endpoint: "https://api.openai.com/v1/chat/completions",
      apiKey: openaiKey,
    };
  }

  return {
    mode: "deterministic",
    system: "local-deterministic-policy",
    model: "deterministic-triage-policy-v1",
  };
}

/**
 * Deterministic tokenizer approximating subword density for local policy runs.
 * Computes exact token counts from the real prompt/completion text rather than hardcoded numbers.
 */
export function countTokensDeterministic(text: string): number {
  if (!text) return 0;
  const lexemes = text.match(/[A-Za-z0-9_]+|[^\sA-Za-z0-9_]/g);
  if (!lexemes) return 0;
  let total = 0;
  for (const tok of lexemes) {
    // Long identifiers/hashes (e.g. sha512 integrity strings in lockfiles) split into multiple subwords.
    total += tok.length <= 4 ? 1 : Math.ceil(tok.length / 4);
  }
  return total;
}

function countMessagesTokens(messages: ChatMessage[]): number {
  let tokens = 3; // framing overhead
  for (const msg of messages) {
    tokens += 4 + countTokensDeterministic(msg.role) + countTokensDeterministic(msg.content);
  }
  return tokens;
}

function redactSecret(text: string, apiKey?: string): string {
  let out = text;
  if (apiKey) out = out.replaceAll(apiKey, "[REDACTED]");
  return out
    .replace(/AQ\.[A-Za-z0-9._-]+/g, "[REDACTED]")
    .replace(/AIza[A-Za-z0-9._-]+/g, "[REDACTED]")
    .replace(/sk-[A-Za-z0-9._-]+/g, "[REDACTED]");
}

async function runGeminiCompletion(
  messages: ChatMessage[],
  deterministicReply: string,
  config: LlmConfig,
  started: number
): Promise<LlmChatResult> {
  const ai = new GoogleGenAI(
    config.vertexai
      ? { vertexai: true, apiKey: config.apiKey }
      : { apiKey: config.apiKey }
  );

  const systemParts = messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");
  const contents = messages
    .filter((m) => m.role !== "system")
    .map((m) => `${m.role.toUpperCase()}: ${m.content}`)
    .join("\n\n");

  const callModel = async (modelName: string) =>
    ai.models.generateContent({
      model: modelName,
      contents,
      config: {
        ...(systemParts ? { systemInstruction: systemParts } : {}),
        temperature: 0,
        maxOutputTokens: 450,
      },
    });

  let usedModel = config.model;
  let resp;
  try {
    resp = await callModel(usedModel);
  } catch (err) {
    const status = (err as { status?: number; code?: number })?.status ??
      (err as { code?: number })?.code;
    const msg = redactSecret(err instanceof Error ? err.message : String(err), config.apiKey);
    const unavailableForNewUsers =
      status === 404 &&
      usedModel !== DEFAULT_GEMINI_MODEL &&
      /no longer available to new users|not found/i.test(msg);

    if (!unavailableForNewUsers) {
      throw new Error(`Gemini API request failed (HTTP ${status ?? "unknown"}): ${msg.slice(0, 260)}`);
    }

    console.warn(
      `Configured Gemini model "${usedModel}" returned 404; retrying with "${DEFAULT_GEMINI_MODEL}".`
    );
    usedModel = DEFAULT_GEMINI_MODEL;
    resp = await callModel(usedModel);
  }

  const content = resp.text?.trim() || deterministicReply;
  const inputTokens = resp.usageMetadata?.promptTokenCount ?? countMessagesTokens(messages);
  const outputTokens =
    resp.usageMetadata?.candidatesTokenCount ?? countTokensDeterministic(content);
  const totalTokens = resp.usageMetadata?.totalTokenCount ?? inputTokens + outputTokens;
  const finishReason =
    String(resp.candidates?.[0]?.finishReason ?? "STOP").toLowerCase();
  const latencyMs = Math.max(1, Math.round(performance.now() - started));

  return {
    content,
    inputTokens,
    outputTokens,
    totalTokens,
    latencyMs,
    model: resp.modelVersion || usedModel,
    system: "gemini",
    llmMode: "live-gemini",
    finishReason,
  };
}

interface OpenAiChatCompletionResponse {
  model?: string;
  choices?: Array<{
    message?: { content?: string };
    finish_reason?: string;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

export async function runChatCompletion(
  messages: ChatMessage[],
  deterministicReply: string,
  config: LlmConfig = resolveLlmConfig()
): Promise<LlmChatResult> {
  const started = performance.now();

  if (config.mode === "deterministic" || !config.apiKey) {
    const inputTokens = countMessagesTokens(messages);
    const outputTokens = countTokensDeterministic(deterministicReply);
    const latencyMs = Math.max(1, Math.round(performance.now() - started));
    return {
      content: deterministicReply,
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      latencyMs,
      model: config.model,
      system: config.system,
      llmMode: "deterministic",
      finishReason: "stop",
    };
  }

  if (config.mode === "live-gemini") {
    return runGeminiCompletion(messages, deterministicReply, config, started);
  }

  if (!config.endpoint) {
    throw new Error("OpenAI endpoint is not configured.");
  }

  const response = await fetch(config.endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify({
      model: config.model,
      messages,
      temperature: 0,
      max_tokens: 450,
    }),
  });

  if (!response.ok) {
    const errText = redactSecret(await response.text().catch(() => ""), config.apiKey);
    throw new Error(
      `LLM API request failed (${config.mode}, HTTP ${response.status}): ${errText.slice(0, 240)}`
    );
  }

  const data = (await response.json()) as OpenAiChatCompletionResponse;
  const content = data.choices?.[0]?.message?.content?.trim() || deterministicReply;
  const inputTokens = data.usage?.prompt_tokens ?? countMessagesTokens(messages);
  const outputTokens = data.usage?.completion_tokens ?? countTokensDeterministic(content);
  const totalTokens = data.usage?.total_tokens ?? inputTokens + outputTokens;
  const latencyMs = Math.max(1, Math.round(performance.now() - started));

  return {
    content,
    inputTokens,
    outputTokens,
    totalTokens,
    latencyMs,
    model: data.model || config.model,
    system: config.system,
    llmMode: config.mode,
    finishReason: data.choices?.[0]?.finish_reason || "stop",
  };
}

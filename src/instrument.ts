import * as Sentry from "@sentry/node";
import type { Transport, TransportRequest } from "@sentry/core";

export interface CapturedEnvelope {
  raw: string;
  headers: Record<string, unknown>;
  items: Array<{
    header: Record<string, unknown>;
    payload: unknown;
  }>;
}

export interface InitSentryOptions {
  /** Override DSN (defaults to process.env.SENTRY_DSN). */
  dsn?: string;
  /** Environment name (defaults to process.env.SENTRY_ENVIRONMENT ?? "dev"). */
  environment?: string;
  /** Release string (defaults to process.env.SENTRY_RELEASE ?? "repo-triage-agent@0.1.0"). */
  release?: string;
  /** If true, throws/exits when SENTRY_DSN is missing. */
  requireDsn?: boolean;
  /**
   * Optional custom transport hook strictly for offline node:test span capture.
   * Never used by the live CLI (npm run trace:buggy / npm run trace:fixed).
   */
  transportOverride?: (envelope: CapturedEnvelope) => void;
}

export const MISSING_DSN_MESSAGE = [
  "ERROR: SENTRY_DSN is not set.",
  "",
  "Live tracing commands require a real Sentry DSN so traces are uploaded to Sentry:",
  "  1. Copy .env.example to .env",
  "  2. Set SENTRY_DSN=https://<key>@<org>.ingest.sentry.io/<project>",
  "  3. Re-run `npm run trace:buggy` or `npm run trace:fixed`",
  "",
  "For offline verification without uploading to Sentry, run `npm test`.",
].join("\n");

export function assertSentryDsn(dsn: string | undefined): string {
  const trimmed = dsn?.trim();
  if (!trimmed) {
    throw new Error(MISSING_DSN_MESSAGE);
  }
  return trimmed;
}

export function parseSentryEnvelope(raw: string): CapturedEnvelope {
  const lines = raw.split(/\r?\n/).filter((l) => l.length > 0);
  const headers = lines[0] ? (JSON.parse(lines[0]) as Record<string, unknown>) : {};
  const items: CapturedEnvelope["items"] = [];
  for (let i = 1; i < lines.length; i += 2) {
    const header = JSON.parse(lines[i]) as Record<string, unknown>;
    const payloadLine = lines[i + 1];
    let payload: unknown = payloadLine;
    if (payloadLine !== undefined) {
      try {
        payload = JSON.parse(payloadLine);
      } catch {
        payload = payloadLine;
      }
    }
    items.push({ header, payload });
  }
  return { raw, headers, items };
}

function makeCaptureTransport(
  onEnvelope: (envelope: CapturedEnvelope) => void
): (options: Parameters<typeof Sentry.createTransport>[0]) => Transport {
  return (options) =>
    Sentry.createTransport(options, async (request: TransportRequest) => {
      const bodyStr =
        typeof request.body === "string"
          ? request.body
          : Buffer.from(request.body).toString("utf8");
      onEnvelope(parseSentryEnvelope(bodyStr));
      return { statusCode: 200 };
    });
}

export function initSentry(options: InitSentryOptions = {}): {
  initialized: boolean;
  dsnConfigured: boolean;
  environment: string;
  release: string;
} {
  const rawDsn = options.dsn ?? process.env.SENTRY_DSN;
  const environment = options.environment ?? process.env.SENTRY_ENVIRONMENT ?? "dev";
  const release = options.release ?? process.env.SENTRY_RELEASE ?? "repo-triage-agent@0.1.0";

  if (options.requireDsn && !options.transportOverride) {
    assertSentryDsn(rawDsn);
  }

  const effectiveDsn = rawDsn?.trim() || undefined;
  if (!effectiveDsn) {
    return { initialized: false, dsnConfigured: false, environment, release };
  }

  Sentry.init({
    dsn: effectiveDsn,
    environment,
    release,
    tracesSampleRate: 1.0,
    sendDefaultPii: true,
    // Disable auto LLM SDK integrations so manual gen_ai.chat spans are never duplicated.
    // Verified constant names in @sentry/core@10.78.2: "Google_GenAI" and "OpenAI".
    integrations: (defaults) =>
      defaults.filter(
        (integration) =>
          integration.name !== "Google_GenAI" && integration.name !== "OpenAI"
      ),
    ...(options.transportOverride
      ? { transport: makeCaptureTransport(options.transportOverride) }
      : {}),
  });

  return { initialized: true, dsnConfigured: true, environment, release };
}

export async function flushSentry(timeoutMs = 5000): Promise<boolean> {
  if (!Sentry.isInitialized()) return false;
  return Sentry.flush(timeoutMs);
}

export async function closeSentry(timeoutMs = 5000): Promise<boolean> {
  if (!Sentry.isInitialized()) return false;
  return Sentry.close(timeoutMs);
}

import type { BusMessage, TranscriptUplinkBusError } from "./bus-types";

export type TranscriptUplinkFailureFields = {
  readonly message: string;
  readonly retryable?: unknown;
  readonly retryAfterMs?: unknown;
  readonly fallbackAllowed?: unknown;
  readonly credentialRejected?: unknown;
  readonly spoolPath?: unknown;
  readonly startupReadFailure?: unknown;
};

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function retryDelayMs(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.trunc(value));
}

function flag(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

export function transcriptUplinkBusError(
  fields: TranscriptUplinkFailureFields,
): TranscriptUplinkBusError {
  const retryAfterMs = retryDelayMs(fields.retryAfterMs);
  const fallbackAllowed = flag(fields.fallbackAllowed);
  const credentialRejected = flag(fields.credentialRejected);
  const spoolPath = nonEmptyString(fields.spoolPath);
  const startupReadFailure = flag(fields.startupReadFailure);
  return {
    ok: false,
    retryable: flag(fields.retryable) ?? false,
    message: fields.message,
    ...(retryAfterMs === undefined ? {} : { retry_after_ms: retryAfterMs }),
    ...(fallbackAllowed === undefined
      ? {}
      : { fallback_allowed: fallbackAllowed }),
    ...(credentialRejected === undefined
      ? {}
      : { credential_rejected: credentialRejected }),
    ...(spoolPath === undefined ? {} : { spool_path: spoolPath }),
    ...(startupReadFailure === undefined
      ? {}
      : { startup_read_failure: startupReadFailure }),
  };
}

export function transcriptUplinkDetach(
  message: string,
  spoolPath: unknown,
): BusMessage {
  const path = nonEmptyString(spoolPath);
  return {
    kind: "edge.transcript.uplink.detach",
    message,
    ...(path === undefined ? {} : { spool_path: path }),
  };
}

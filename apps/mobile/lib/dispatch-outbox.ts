import type { OutboxEntry } from "@platform/engine";

export type MobileDispatchOutboxEntry = OutboxEntry;

export function toDispatchEntry(
  value: unknown,
): MobileDispatchOutboxEntry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const parsed = value as Partial<MobileDispatchOutboxEntry>;
  if (
    typeof parsed.id !== "string" ||
    typeof parsed.action !== "string" ||
    (parsed.accountId !== undefined && typeof parsed.accountId !== "string") ||
    typeof parsed.ts !== "number" ||
    !Number.isFinite(parsed.ts)
  ) {
    return null;
  }
  if (
    parsed.attempts !== undefined &&
    (!Number.isInteger(parsed.attempts) || parsed.attempts < 0)
  ) {
    return null;
  }
  return {
    id: parsed.id,
    action: parsed.action,
    args: parsed.args,
    patches: parsed.patches,
    result: parsed.result,
    ts: parsed.ts,
    ...(typeof parsed.accountId === "string"
      ? { accountId: parsed.accountId }
      : {}),
    ...(typeof parsed.queuedAt === "number" && Number.isFinite(parsed.queuedAt)
      ? { queuedAt: parsed.queuedAt }
      : {}),
    ...(parsed.attempts !== undefined ? { attempts: parsed.attempts } : {}),
    ...(typeof parsed.owner === "string" ? { owner: parsed.owner } : {}),
    ...(typeof parsed.operationSchemaVersion === "number"
      ? { operationSchemaVersion: parsed.operationSchemaVersion }
      : {}),
    ...(typeof parsed.coalesceKey === "string"
      ? { coalesceKey: parsed.coalesceKey }
      : {}),
    ...(Array.isArray(parsed.locks) ? { locks: parsed.locks } : {}),
    ...(Array.isArray(parsed.after) &&
    parsed.after.every((id) => typeof id === "string")
      ? { after: parsed.after }
      : {}),
  };
}

import { createHash } from "node:crypto";

type EscalationState = "pending" | "asked" | "closed";

export const REFUSAL_ESCALATION_LIMIT = 256;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [
          key,
          canonical((value as Record<string, unknown>)[key]),
        ]),
    );
  return value;
}

function invocationKey(hook: Record<string, unknown>) {
  return createHash("sha256")
    .update(String(hook.tool_name))
    .update("\0")
    .update(JSON.stringify(canonical(hook.tool_input ?? null)) ?? "")
    .digest("hex");
}

class RefusalEscalation {
  private readonly calls = new Map<string, EscalationState>();

  constructor(private readonly limit = REFUSAL_ESCALATION_LIMIT) {}

  refused(hook: Record<string, unknown>) {
    if (hook.permission_mode !== "auto") return {};
    const key = invocationKey(hook);
    if (this.calls.has(key)) {
      this.calls.set(key, "closed");
      return {};
    }
    if (this.calls.size >= this.limit) return {};
    this.calls.set(key, "pending");
    return {
      hookSpecificOutput: { hookEventName: "PermissionDenied", retry: true },
    };
  }

  takePending(hook: Record<string, unknown>) {
    if (this.calls.size === 0) return false;
    const key = invocationKey(hook);
    if (this.calls.get(key) !== "pending") return false;
    if (hook.permission_mode !== "auto") {
      this.calls.set(key, "closed");
      return false;
    }
    this.calls.set(key, "asked");
    return true;
  }
}

const sessions = new WeakMap<object, RefusalEscalation>();

export function escalateRefusal(owner: object, hook: Record<string, unknown>) {
  if (hook.permission_mode !== "auto") return {};
  const escalation = sessions.get(owner) ?? new RefusalEscalation();
  sessions.set(owner, escalation);
  return escalation.refused(hook);
}

export function escalatedPreTool(
  owner: object,
  hook: Record<string, unknown>,
): object {
  return sessions.get(owner)?.takePending(hook)
    ? {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "ask",
        },
      }
    : {};
}

export function endRefusalEscalation(owner: object) {
  sessions.delete(owner);
}

import type { ApprovalLevel } from "@codecast/policy/approval-policy";
import { MAX_TURN_RESUME_ATTEMPTS } from "./turnClaims.js";
import {
  sandboxResumeParams,
  type ApprovalPolicy,
  type SandboxMode,
  type SandboxPolicy,
  type ThreadResumeParams,
  type ThreadResumeResponse,
  type Turn,
} from "./codex-app-server.js";

export type AppServerThreadEntry = {
  threadId: string;
  conversationId: string;
  cwd?: string;
  approvalPolicy?: ApprovalPolicy;
  policyLevel?: ApprovalLevel;
  sandbox?: SandboxMode;
};

export type PersistedCodexThread = {
  threadId: string;
  updatedAt: number;
  cwd?: string;
  approvalPolicy?: ApprovalPolicy;
  policyLevel?: ApprovalLevel;
  sandbox?: SandboxMode;
  sandboxPolicy?: SandboxPolicy | null;
  activeTurnId?: string;
  recoveryAttempts?: number;
};

export function buildPersistedCodexThread(input: {
  carried?: PersistedCodexThread;
  threadId: string;
  updatedAt: number;
  cwd?: string;
  approvalPolicy?: ApprovalPolicy;
  policyLevel?: ApprovalLevel;
  sandbox?: SandboxMode;
  sandboxPolicy?: SandboxPolicy | null;
  activeTurnId?: string;
  recoveryAttempts?: number;
}): PersistedCodexThread {
  const { carried, sandboxPolicy } = input;
  const policyLevel = input.policyLevel ?? carried?.policyLevel ?? "always_ask";
  return {
    ...(carried ?? {}),
    threadId: input.threadId,
    updatedAt: input.updatedAt,
    cwd: input.cwd ?? carried?.cwd,
    approvalPolicy: input.approvalPolicy ?? carried?.approvalPolicy,
    policyLevel,
    sandbox:
      sandboxPolicy === undefined
        ? (input.sandbox ?? carried?.sandbox)
        : undefined,
    sandboxPolicy,
    ...(input.activeTurnId !== undefined
      ? { activeTurnId: input.activeTurnId }
      : {}),
    ...(input.recoveryAttempts !== undefined
      ? { recoveryAttempts: input.recoveryAttempts }
      : {}),
  };
}

export function normalizePersistedCodexThread(
  record: PersistedCodexThread,
  updatedAt: number,
  resolvedPolicyLevel?: ApprovalLevel,
): PersistedCodexThread {
  return {
    threadId: record.threadId,
    updatedAt,
    cwd: record.cwd,
    approvalPolicy: record.approvalPolicy,
    policyLevel: record.policyLevel ?? resolvedPolicyLevel ?? "always_ask",
    sandbox: record.sandbox,
    sandboxPolicy: record.sandboxPolicy,
    activeTurnId: record.activeTurnId,
    recoveryAttempts: record.recoveryAttempts,
  };
}

export async function queryApprovalPolicyLevel(
  client: { query(name: any, args: Record<string, unknown>): Promise<unknown> },
  conversationId: string,
  actionType = "*",
  apiToken?: string,
): Promise<ApprovalLevel> {
  const result = (await client.query(
    "approvalPolicy:resolveForConversation" as any,
    {
      conversation_id: conversationId,
      action_type: actionType,
      api_token: apiToken,
    },
  )) as { level?: string } | null;
  const level = result?.level;
  return level === "agent_decides" ||
    level === "always_ask" ||
    level === "always_allow" ||
    level === "never"
    ? level
    : "always_ask";
}

export async function resolveCodexPolicyLevel(
  syncService:
    | {
        resolveApprovalPolicy?: (
          conversationId: string,
        ) => Promise<ApprovalLevel>;
        getClient?: () => {
          query(name: any, args: Record<string, unknown>): Promise<unknown>;
        };
        getApiToken?: () => string | undefined;
      }
    | null
    | undefined,
  conversationId: string | undefined,
  explicit?: ApprovalLevel,
): Promise<ApprovalLevel> {
  if (explicit !== undefined) return explicit;
  if (!syncService || !conversationId) return "always_ask";
  try {
    if (syncService.resolveApprovalPolicy) {
      return await syncService.resolveApprovalPolicy(conversationId);
    }
    if (syncService.getClient) {
      return await queryApprovalPolicyLevel(
        syncService.getClient(),
        conversationId,
        "*",
        syncService.getApiToken?.(),
      );
    }
  } catch {
    return "always_ask";
  }
  return "always_ask";
}

export function clampCodexLaunchPermissions(
  policyLevel: ApprovalLevel,
  permissions: { approvalPolicy: ApprovalPolicy; sandbox: SandboxMode },
): {
  approvalPolicy: ApprovalPolicy;
  sandbox: SandboxMode;
  policyLevel: ApprovalLevel;
} {
  if (policyLevel === "never") {
    return {
      approvalPolicy: "untrusted",
      sandbox: "read-only",
      policyLevel,
    };
  }
  return { ...permissions, policyLevel };
}

export function persistedCodexTurnStart(input: {
  entry: AppServerThreadEntry;
  previous?: PersistedCodexThread;
  turnId: string;
  sandboxPolicy?: SandboxPolicy | null;
  recovering: boolean;
  updatedAt?: number;
}): PersistedCodexThread {
  const { entry, previous } = input;
  const carried = previous?.threadId === entry.threadId ? previous : undefined;
  return buildPersistedCodexThread({
    carried,
    threadId: entry.threadId,
    cwd: entry.cwd,
    approvalPolicy: entry.approvalPolicy,
    policyLevel: entry.policyLevel,
    sandbox: entry.sandbox,
    sandboxPolicy: input.sandboxPolicy,
    updatedAt: input.updatedAt ?? Date.now(),
    activeTurnId: input.turnId,
    recoveryAttempts: input.recovering ? previous?.recoveryAttempts : 0,
  });
}

/**
 * What to write to disk as a thread's policy. This is the production decision,
 * shared by every persist site in the daemon.
 *
 * While an override is in flight the answer is `null`, never the previous
 * value. The previous value is the BROADER one, so reusing it would let a crash
 * or a lost response restore access the thread may no longer have. A record with
 * a null policy resumes read-only. Older versions also used absence for invalidation.
 */
export function persistedPolicyFor(input: {
  pending: boolean;
  invalidated?: boolean;
  live?: SandboxPolicy;
  previous?: SandboxPolicy | null;
}): SandboxPolicy | null | undefined {
  if (input.pending || input.invalidated) return null;
  return input.live ?? input.previous;
}

/**
 * Updates ONLY the policy on an existing record, in place.
 *
 * A policy refresh is not a lifecycle event: it must not replace the record,
 * because the rehydrate loop captures a record and re-checks it by identity to
 * detect that another path replaced the conversation's work. Replacing the
 * object here would make our own refresh indistinguishable from a real
 * replacement, and a genuine one can keep the same threadId while changing
 * activeTurnId, recoveryAttempts, cwd or approval intent.
 *
 * Returns false when there is no matching record to update, which is not a
 * failure: nothing stored is granting this thread the old policy.
 */
export function applyPolicyInPlace(
  record: PersistedCodexThread | undefined,
  threadId: string,
  policy: SandboxPolicy | null | undefined,
): boolean {
  if (!record || record.threadId !== threadId) return false;
  record.sandboxPolicy = policy ?? null;
  delete record.sandbox;
  return true;
}

/**
 * Wires policy persistence to the client's lifecycle events. Both events mean
 * "this thread's stored policy is now stale", one because the outcome is unknown
 * and one because it is newly known, so both persist the same way.
 */
export function registerPolicyPersistenceHandlers(input: {
  client: { on(event: string, listener: (threadId: string) => void): unknown };
  conversationForThread: (threadId: string) => string | undefined;
  /** Returns false when the record could not be written. */
  persist: (conversationId: string, threadId: string) => boolean;
}): void {
  // Invalidation is a BARRIER: it runs before a request that may change the
  // policy, and throwing here stops that request from reaching the socket. A
  // narrowing must never be in flight while the stored record still grants the
  // old broader access, and a swallowed write error is exactly that state.
  input.client.on("policyInvalidated", (threadId) => {
    const conversationId = input.conversationForThread(threadId);
    if (conversationId === undefined) return;
    if (!input.persist(conversationId, threadId)) {
      throw new Error(
        `could not persist the cleared policy for conversation ${conversationId}`,
      );
    }
  });
  // Confirmation is best effort. A failure here leaves the record with no
  // policy, which resumes restricted: the safe direction, and not worth
  // failing a turn that the server already accepted.
  input.client.on("policyConfirmed", (threadId) => {
    const conversationId = input.conversationForThread(threadId);
    if (conversationId !== undefined) input.persist(conversationId, threadId);
  });
}

export const CODEX_RECOVERY_PROMPT =
  "Codecast restarted while your previous turn was still running. Continue the user's existing task from the saved conversation and current workspace. First check the results of any commands that may already have run; do not repeat completed actions. Respect any pending permission or user decision. Continue until the requested work is complete or you need the user's input.";
// The same cap as every other turn resume (turnClaims.ts).
export const MAX_CODEX_RECOVERY_ATTEMPTS = MAX_TURN_RESUME_ATTEMPTS;

/**
 * Params to bring a saved thread back, reproducing the policy it actually ran
 * under. A recorded `sandboxPolicy` is authoritative and restores writable roots
 * and network access; a legacy record carrying only the coarse `sandbox` mode
 * replays that mode, which is the most the protocol can express for it.
 *
 * A record with NEITHER may be an invalidation from an older version and resumes read-only.
 * A null policy records invalidation and must resume read-only, even when a
 * stale coarse mode or the configured default grants broader access.
 */
export function codexResumeParams(
  record: PersistedCodexThread,
  approvalPolicy: ApprovalPolicy,
): ThreadResumeParams {
  if (record.policyLevel === "never") {
    return {
      threadId: record.threadId,
      ...(record.cwd ? { cwd: record.cwd } : {}),
      approvalPolicy: "untrusted",
      sandbox: "read-only",
    };
  }
  const fromPolicy = sandboxResumeParams(record.sandboxPolicy);
  const sandbox =
    record.sandboxPolicy === null
      ? "read-only"
      : (fromPolicy.sandbox ??
        (record.sandboxPolicy ? "read-only" : (record.sandbox ?? "read-only")));
  return {
    threadId: record.threadId,
    ...(record.cwd ? { cwd: record.cwd } : {}),
    approvalPolicy,
    ...(sandbox ? { sandbox } : {}),
    ...(fromPolicy.config ? { config: fromPolicy.config } : {}),
  };
}

export function codexRecoveryAction(
  record: PersistedCodexThread,
  thread: ThreadResumeResponse["thread"],
): "none" | "settled" | "active" | "continue" | "exhausted" {
  if (!record.activeTurnId) return "none";
  if (thread.status?.type === "active") return "active";
  const latest = thread.turns?.at(-1);
  if (!latest)
    throw new Error("Codex recovery could not inspect the last turn");
  if (latest.id !== record.activeTurnId || latest.status === "completed")
    return "settled";
  if (latest.status === "failed") return "settled";
  return (record.recoveryAttempts ?? 0) >= MAX_CODEX_RECOVERY_ATTEMPTS
    ? "exhausted"
    : "continue";
}

export function settledCodexRecord(
  record: PersistedCodexThread,
  turnId: string,
): PersistedCodexThread {
  return record.activeTurnId === turnId
    ? { ...record, activeTurnId: undefined, recoveryAttempts: undefined }
    : record;
}

export async function recoverCodexTurn(options: {
  record: PersistedCodexThread;
  thread: ThreadResumeResponse["thread"];
  save: (record: PersistedCodexThread) => void;
  start: (input: {
    threadId: string;
    input: Array<{ type: "text"; text: string }>;
  }) => Promise<{ turn: Turn }>;
}): Promise<ReturnType<typeof codexRecoveryAction>> {
  const { record, thread, save, start } = options;
  const action = codexRecoveryAction(record, thread);
  if (action === "settled")
    save(settledCodexRecord(record, record.activeTurnId!));
  if (action === "continue") {
    save({ ...record, recoveryAttempts: (record.recoveryAttempts ?? 0) + 1 });
    await start({
      threadId: record.threadId,
      input: [{ type: "text", text: CODEX_RECOVERY_PROMPT }],
    });
  }
  return action;
}

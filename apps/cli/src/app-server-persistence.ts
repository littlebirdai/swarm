import {
  appServerThreads,
  persistedAppServerThreads,
  appServerConversations,
  type PersistedAppServerThreadRecord,
} from "./transcript-pass-state.js";
import {
  conversationUsesCodexAppServer,
  isMissingAppServerThreadError,
} from "./resume-transcript-rules.js";
import { sendAgentStatus } from "./agent-status-send.js";
import * as fs from "fs";
import {
  MAX_CODEX_RECOVERY_ATTEMPTS,
  applyPolicyInPlace,
  codexResumeParams,
  buildPersistedCodexThread,
  codexApprovalSettings,
  normalizePersistedCodexThread,
  persistedPolicyFor,
  recoverCodexTurn,
  settledCodexRecord,
  type PersistedCodexThread,
} from "./codexTurnRecovery.js";
import { deviceId } from "./remote/device.js";
import { type SandboxPolicy } from "./codex-app-server.js";
import { log, logError, logConvexFailure } from "./daemon-log.js";
import { heartbeatHost } from "./heartbeat-host.js";
import {
  upsertAppServerThreadRegistration,
  persistAppServerThreadRegistrations,
  appServerRecoveryRetryAt,
  removeAppServerThreadRegistration,
  findActiveTurnForThread,
  appServerTurnProgress,
  makeAppServerTurnProgress,
  appServerRecoveringThreads,
  APP_SERVER_THREAD_TTL_MS,
} from "./app-server-registry.js";

/**
 * The policy the live client recorded for a thread, falling back to whatever the
 * record already held. Read at persist time rather than threaded through every
 * registration call site, because the client learns it from the server's own
 * start, resume and fork responses.
 */
export function policyForPersist(
  threadId: string,
  previous?: PersistedCodexThread,
): SandboxPolicy | null | undefined {
  return persistedPolicyFor({
    pending: !!heartbeatHost()
      .codexAppServerInstance()
      ?.hasPendingPolicyChange(threadId),
    invalidated: !!heartbeatHost()
      .codexAppServerInstance()
      ?.isPolicyInvalidated(threadId),
    live: heartbeatHost().codexAppServerInstance()?.policyForThread(threadId),
    previous: previous?.sandboxPolicy,
  });
}

export function registerAppServerConversation(
  conversationId: string,
  threadId: string,
  opts: Partial<
    Pick<
      PersistedCodexThread,
      "cwd" | "updatedAt" | "approvalPolicy" | "sandbox"
    >
  > & { persist?: boolean } = {},
): void {
  const updatedAt = opts.updatedAt ?? Date.now();
  const existingConversation = appServerThreads.get(threadId)?.conversationId;
  upsertAppServerThreadRegistration(
    appServerThreads,
    appServerConversations,
    conversationId,
    threadId,
    {
      cwd: opts.cwd,
      approvalPolicy: opts.approvalPolicy,
      sandbox: opts.sandbox,
    },
  );
  if (!opts.persist) return;
  if (existingConversation && existingConversation !== conversationId) {
    persistedAppServerThreads.delete(existingConversation);
  }
  const previous = persistedAppServerThreads.get(conversationId);
  const carried = previous?.threadId === threadId ? previous : undefined;
  persistedAppServerThreads.set(
    conversationId,
    buildPersistedCodexThread({
      carried,
      threadId,
      updatedAt,
      cwd: opts.cwd,
      approvalPolicy: opts.approvalPolicy,
      sandbox: opts.sandbox,
      sandboxPolicy: policyForPersist(threadId, carried),
    }),
  );
  persistAppServerThreadRegistrations();
}

/** Keeps a stopped thread resumable on demand: its record stays, its turn is no longer in flight. */
export function settlePersistedAppServerConversation(
  conversationId: string,
): void {
  const record = persistedAppServerThreads.get(conversationId);
  if (!record) return;
  appServerRecoveryRetryAt.delete(conversationId);
  if (record.activeTurnId)
    persistedAppServerThreads.set(
      conversationId,
      settledCodexRecord(record, record.activeTurnId),
    );
  persistAppServerThreadRegistrations();
}

export function forgetPersistedAppServerConversation(
  conversationId: string,
): void {
  if (!persistedAppServerThreads.delete(conversationId)) return;
  appServerRecoveryRetryAt.delete(conversationId);
  persistAppServerThreadRegistrations();
}

/**
 * Persists a policy change and NOTHING else. Deliberately not
 * markAppServerConversationResumable, which writes a fresh lifecycle record: the
 * rehydrate loop detects a replaced conversation by object identity, so a policy
 * refresh has to leave the record it updates in place.
 */
export function persistThreadPolicyOnly(
  conversationId: string,
  threadId: string,
): boolean {
  const record = persistedAppServerThreads.get(conversationId);
  if (!applyPolicyInPlace(record, threadId, policyForPersist(threadId, record)))
    return true;
  return persistAppServerThreadRegistrations();
}

export function markAppServerConversationResumable(
  conversationId: string,
  threadId?: string,
  updatedAt: number = Date.now(),
): boolean {
  const resolvedThreadId =
    threadId ?? appServerConversations.get(conversationId);
  if (!resolvedThreadId) return false;
  const liveEntry = appServerThreads.get(resolvedThreadId);
  const previous = persistedAppServerThreads.get(conversationId);
  // A thread the live map has forgotten still has a saved cwd, policy and
  // sandbox worth keeping: erasing them here is what left records that later
  // resumed under whatever default Codex chose.
  const carried =
    previous?.threadId === resolvedThreadId ? previous : undefined;
  persistedAppServerThreads.set(
    conversationId,
    buildPersistedCodexThread({
      carried,
      threadId: resolvedThreadId,
      updatedAt,
      cwd: liveEntry?.cwd,
      approvalPolicy: liveEntry?.approvalPolicy,
      sandbox: liveEntry?.sandbox,
      sandboxPolicy: policyForPersist(resolvedThreadId, carried),
    }),
  );
  return persistAppServerThreadRegistrations();
}

export async function rehydratePersistedAppServerThreads(
  requestedConversations: ReadonlySet<string> = new Set(),
): Promise<void> {
  const server = heartbeatHost().codexAppServerInstance();
  if (
    !server?.running ||
    heartbeatHost().appServerShuttingDown() ||
    persistedAppServerThreads.size === 0
  )
    return;

  const entries = [...persistedAppServerThreads.entries()];
  let resumed = 0;
  let dropped = 0;

  for (const [conversationId, record] of entries) {
    if (!server.running || heartbeatHost().appServerShuttingDown()) break;
    if (!record.activeTurnId && !requestedConversations.has(conversationId))
      continue;
    if (persistedAppServerThreads.get(conversationId) !== record) continue;
    if (heartbeatHost().pendingAgentSwitches().has(conversationId)) continue;
    if ((appServerRecoveryRetryAt.get(conversationId) ?? 0) > Date.now())
      continue;
    const service = heartbeatHost().syncServiceRef();
    if (service) {
      const switched = await service.getConversationLifecycle(conversationId);
      if (
        switched?.hideStateKnown &&
        switched.agentType &&
        !conversationUsesCodexAppServer(switched.agentType)
      ) {
        dropped++;
        const staleThreadId = appServerConversations.get(conversationId);
        if (staleThreadId) {
          removeAppServerThreadRegistration(
            appServerThreads,
            appServerConversations,
            conversationId,
            staleThreadId,
          );
        }
        forgetPersistedAppServerConversation(conversationId);
        log(
          `[codex-app-server] dropping persisted thread for ${conversationId.slice(0, 12)} — conversation is ${switched.agentType}, not Codex after switch`,
        );
        continue;
      }
    } else {
      // Don't revive a Codex thread until we can read the conversation's agent.
      continue;
    }
    if (
      appServerConversations.has(conversationId) &&
      (!record.activeTurnId || findActiveTurnForThread(record.threadId))
    )
      continue;
    try {
      let hasPendingMessages = false;
      if (record.activeTurnId) {
        if (!service) continue;
        const [lifecycle, owner] = await Promise.all([
          service.getConversationLifecycle(conversationId),
          service.getConversationOwnerInfo(conversationId),
        ]);
        if (!lifecycle?.hideStateKnown || !owner)
          throw new Error(
            "Codex recovery is waiting to verify the conversation owner and lifecycle",
          );
        if (
          lifecycle.inboxKilledAt ||
          lifecycle.closed ||
          lifecycle.status === "completed" ||
          owner.ownerDeviceId !== deviceId()
        ) {
          forgetPersistedAppServerConversation(conversationId);
          continue;
        }
        hasPendingMessages = !!lifecycle.hasPendingMessages;
        if (hasPendingMessages && appServerConversations.has(conversationId))
          continue;
      }
      const { thread, model, sandbox } = await server.threadResume(
        codexResumeParams(record),
      );
      if (
        heartbeatHost().appServerShuttingDown() ||
        !server.running ||
        persistedAppServerThreads.get(conversationId) !== record ||
        heartbeatHost().pendingAgentSwitches().has(conversationId)
      )
        continue;
      registerAppServerConversation(conversationId, record.threadId, {
        cwd: record.cwd,
        updatedAt: record.updatedAt,
        persist: false,
        ...codexApprovalSettings,
      });
      log(
        `[codex-app-server] resumed thread ${record.threadId.slice(0, 8)} policy=${sandbox?.type ?? "server-default"}`,
      );
      // The server row that names this thread may be gone (reaped while the
      // daemon was down). Heartbeats only refresh a row that exists, and the
      // thread id is how the server tells which conversation a status write,
      // or a line its agent posts, belongs to: register it as the start path does.
      heartbeatHost()
        .syncServiceRef()
        ?.registerManagedSession(
          record.threadId,
          process.pid,
          undefined,
          conversationId,
        )
        .catch(logConvexFailure);
      heartbeatHost().ensureManagedSessionHeartbeat(record.threadId);
      resumed++;
      const active = thread.turns
        ?.filter((t) => t.status === "inProgress")
        .at(-1);
      if (active && !appServerTurnProgress.has(active.id)) {
        const progress = makeAppServerTurnProgress(record.threadId, model);
        progress.items = active.items?.slice() ?? [];
        appServerTurnProgress.set(active.id, progress);
      }
      if (hasPendingMessages) continue;
      appServerRecoveringThreads.add(record.threadId);
      try {
        const action = await recoverCodexTurn({
          record,
          thread,
          save: (next) => {
            persistedAppServerThreads.set(conversationId, next);
            persistAppServerThreadRegistrations();
          },
          start: (input) => server.turnStart(input),
        });
        if (action === "exhausted")
          throw new Error(
            `Codex could not continue after ${MAX_CODEX_RECOVERY_ATTEMPTS} recovery attempts. The saved conversation is intact; send a message to retry.`,
          );
        if (action === "continue") {
          log(
            `[codex-app-server] recovered interrupted turn ${record.activeTurnId?.slice(0, 8)} for conv=${conversationId.slice(0, 12)}`,
          );
          heartbeatHost()
            .syncServiceRef()
            ?.setSessionError(conversationId, undefined, { force: true })
            .catch(logConvexFailure);
        }
        appServerRecoveryRetryAt.delete(conversationId);
      } finally {
        appServerRecoveringThreads.delete(record.threadId);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isMissingAppServerThreadError(err)) {
        dropped++;
        forgetPersistedAppServerConversation(conversationId);
      } else {
        appServerRecoveryRetryAt.set(conversationId, Date.now() + 30_000);
      }
      logError(
        `[codex-app-server] recovery failed for conv=${conversationId.slice(0, 12)}`,
        err instanceof Error ? err : new Error(message),
      );
      const syncServiceRef = heartbeatHost().syncServiceRef();
      if (record.activeTurnId && syncServiceRef) {
        sendAgentStatus(
          syncServiceRef,
          conversationId,
          record.threadId,
          "stopped",
        );
        syncServiceRef
          .setSessionError(conversationId, message, { force: true })
          .catch(logConvexFailure);
      }
    }
  }

  if (dropped > 0) {
    persistAppServerThreadRegistrations();
  }
  if (resumed > 0 || dropped > 0) {
    log(
      `[codex-app-server] rehydrated ${resumed} persisted thread(s), dropped ${dropped}`,
    );
  }
}

export function loadPersistedAppServerThreadRegistrations(): void {
  try {
    if (!fs.existsSync(heartbeatHost().APP_SERVER_THREADS_FILE())) return;
    const raw = JSON.parse(
      fs.readFileSync(heartbeatHost().APP_SERVER_THREADS_FILE(), "utf-8"),
    ) as Record<string, PersistedAppServerThreadRecord>;
    const now = Date.now();
    let loaded = 0;
    for (const [conversationId, record] of Object.entries(raw)) {
      if (!record?.threadId) continue;
      const updatedAt = record.updatedAt ?? now;
      if (now - updatedAt >= APP_SERVER_THREAD_TTL_MS) continue;
      persistedAppServerThreads.set(
        conversationId,
        normalizePersistedCodexThread(record, updatedAt),
      );
      loaded++;
    }
    if (loaded > 0) {
      log(`Loaded ${loaded} app-server thread registration(s) from disk`);
    }
  } catch {}
}

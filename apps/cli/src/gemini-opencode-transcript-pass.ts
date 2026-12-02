import * as path from "path";
import {
  runTranscriptPass,
  transcriptOutOfScope,
  geminiWorkspace,
  transcriptCountReplaced,
  TRANSCRIPT_PENDING_ROWS,
  captureTranscriptMapping,
  flushPendingTranscript,
  transcriptRetryOwners,
  retainPendingTranscript,
  transcriptWriter,
  transcriptRetries,
  commitTranscriptIngest,
} from "./transcript-pass-support.js";
import { type SyncService, AuthExpiredError } from "./syncService.js";
import type { ConversationCache } from "./daemon-commands/dependencies.js";
import type { RetryQueue } from "@codecast/transcript-ingest/retry-queue";
import {
  type PendingMessages,
  geminiSyncedCounts,
  syncStats,
  opencodeSyncedCounts,
  startedSessionTmux,
  appServerConversations,
} from "./transcript-pass-state.js";
import { type TitleCache, saveTitleCache } from "./titleCache.js";
import {
  readTranscriptIngest,
  ingestMessageTitle,
} from "./workers/ingest-client.js";
import { log, logTranscriptFailure } from "./daemon-log.js";
import { OpencodeServer } from "./opencodeServer.js";
import {
  type Config,
  isOpencodeServerEnabled,
  opencodeServerPort,
} from "./config/types.js";
import { assembleOpencodeSession, opencodeDbPath } from "./opencodeStorage.js";
import { parseTranscriptFor } from "./parser.js";
import {
  type ExportResult,
  renderConversationHandoff,
} from "./jsonlGenerator.js";
import { chooseClaudeAutoTrim } from "./resumeCommand.js";
import { matchStartedConversation } from "./sessionProcessMatcher.js";
import {
  pendingNativeParents,
  linkPendingNativeChildren,
} from "./spawn-links.js";
import { resolveTurnEndStatus } from "./transcript-turn-status.js";
import { passHost } from "./transcript-pass-host.js";

export async function processGeminiSession(
  ...args: Parameters<typeof processGeminiSessionPass>
): Promise<void> {
  return runTranscriptPass(args[1], path.resolve(args[0]), () =>
    processGeminiSessionPass(...args),
  );
}

async function processGeminiSessionPass(
  filePath: string,
  sessionId: string,
  projectHash: string,
  syncService: SyncService,
  userId: string,
  teamId: string | undefined,
  conversationCache: ConversationCache,
  retryQueue: RetryQueue,
  pendingMessages: PendingMessages,
  titleCache: TitleCache,
  updateStateCallback: () => void,
): Promise<void> {
  if (
    transcriptOutOfScope(
      "Gemini",
      sessionId,
      geminiWorkspace(filePath, passHost().activeConfig() ?? {}),
    )
  )
    return;
  try {
    const ingest = await readTranscriptIngest({
      client: "gemini",
      file: filePath,
      sessionId,
      offset: 0,
    });
    const allMessages = ingest.messages;
    let previousCount = geminiSyncedCounts.get(filePath) || 0;
    if (transcriptCountReplaced(ingest, previousCount)) {
      previousCount = 0;
      geminiSyncedCounts.delete(filePath);
    }

    if (allMessages.length <= previousCount) {
      return;
    }

    const newMessages = allMessages.slice(
      previousCount,
      previousCount + TRANSCRIPT_PENDING_ROWS,
    );
    const committedCount = previousCount + newMessages.length;
    let conversationId = conversationCache[sessionId];

    if (!conversationId) {
      try {
        const firstUserMessage = allMessages.find((msg) => msg.role === "user");
        const title = firstUserMessage
          ? ingestMessageTitle(firstUserMessage)
          : undefined;
        const startTime = allMessages[0]?.timestamp;

        const finishCreate = captureTranscriptMapping(
          sessionId,
          conversationCache,
        );
        conversationId = await syncService.createConversation({
          userId,
          teamId,
          sessionId,
          agentType: "gemini",
          projectPath: undefined,
          slug: undefined,
          title,
          startedAt: startTime,
          parentMessageUuid: undefined,
          gitInfo: undefined,
        });
        conversationId = finishCreate(conversationId);
        conversationCache[sessionId] = conversationId;
        passHost().saveConversationCache(conversationCache);
        log(
          `Created conversation ${conversationId} for Gemini session ${sessionId}`,
        );

        if ((global as any).activeSessions) {
          (global as any).activeSessions.set(conversationId, {
            sessionId,
            conversationId,
            projectPath: "",
          });
        }

        if (
          !(await flushPendingTranscript(
            pendingMessages,
            sessionId,
            conversationId,
            conversationCache,
            syncService,
          ))
        )
          return;
      } catch (err) {
        if (err instanceof AuthExpiredError) {
          if (passHost().handleAuthFailure()) {
            transcriptRetryOwners.defer(path.resolve(filePath), sessionId);
            log("⚠️  Authentication expired - sync paused");
            return;
          }
        }

        const errMsg = err instanceof Error ? err.message : String(err);
        log(
          `Failed to create Gemini conversation, queueing for retry: ${errMsg}`,
        );

        await retainPendingTranscript(
          pendingMessages,
          sessionId,
          newMessages,
          filePath,
          ingest.fileSize,
        );

        const firstUserMessage = allMessages.find((msg) => msg.role === "user");
        const title = firstUserMessage
          ? ingestMessageTitle(firstUserMessage)
          : undefined;

        transcriptWriter.queueConversation(
          retryQueue,
          {
            userId,
            teamId,
            sessionId,
            agentType: "gemini",
            title,
            startedAt: allMessages[0]?.timestamp,
          },
          errMsg,
        );

        return;
      }
    }

    const batchResult = await transcriptWriter.syncMessages(
      newMessages,
      conversationId,
      syncService,
      retryQueue,
      pendingMessages,
      sessionId,
      conversationCache,
    );
    if (batchResult.authExpired) {
      log("⚠️  Authentication expired - sync paused");
      return;
    }
    if (!batchResult.accepted && !batchResult.conversationNotFound) return;
    if (batchResult.conversationNotFound) {
      if (conversationCache[sessionId] !== conversationId) return;
      log(
        `Conversation ${conversationId} not found, invalidating cache and recreating...`,
      );
      delete conversationCache[sessionId];
      passHost().saveConversationCache(conversationCache);

      const firstUserMessage = allMessages.find((msg) => msg.role === "user");
      const title = firstUserMessage
        ? ingestMessageTitle(firstUserMessage)
        : undefined;

      try {
        const finishCreate = captureTranscriptMapping(
          sessionId,
          conversationCache,
        );
        conversationId = await syncService.createConversation({
          userId,
          teamId,
          sessionId,
          agentType: "gemini",
          title,
          startedAt: allMessages[0]?.timestamp,
        });
        conversationId = finishCreate(conversationId);
        conversationCache[sessionId] = conversationId;
        passHost().saveConversationCache(conversationCache);
        log(
          `Recreated conversation ${conversationId} for Gemini session ${sessionId}`,
        );

        const retryResult = await transcriptWriter.syncMessages(
          newMessages,
          conversationId,
          syncService,
          retryQueue,
          pendingMessages,
          sessionId,
          conversationCache,
          [sessionId],
        );
        if (!retryResult.accepted) return;
      } catch (retryErr) {
        const retryErrMsg =
          retryErr instanceof Error ? retryErr.message : String(retryErr);
        transcriptRetries.add(sessionId);
        log(
          `Failed to recreate Gemini conversation and add messages: ${retryErrMsg}`,
        );
        return;
      }
    }

    await commitTranscriptIngest(
      ingest,
      sessionId,
      conversationId,
      conversationCache,
      () => {
        geminiSyncedCounts.set(filePath, committedCount);
      },
      [sessionId],
      undefined,
      newMessages,
    );
    if (committedCount < allMessages.length) transcriptRetries.add(sessionId);
    log(
      `Synced ${newMessages.length} Gemini messages for session ${sessionId}`,
    );
    syncStats.messagesSynced += newMessages.length;
    syncStats.sessionsActive.add(sessionId);
    passHost().tryRegisterSessionProcess(sessionId, "gemini");

    updateStateCallback();
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logTranscriptFailure(
      `Error processing Gemini session file ${filePath}`,
      errMsg,
    );
    throw err;
  }
}

// The opencode `serve` sidecar (opencodeServer.ts) is a daemon-wide, LAZY singleton:
// its only job today is the fork-by-id API, which is rare, so — unlike the codex
// app-server (a per-turn transport spun up at boot) — we don't keep a serve process
// running on every machine. It starts on the first fork that needs it, tears itself
// down after an idle timeout (the serve HTTP surface is unauthenticated, so we don't
// leave it up forever after a single fork), and is also stopped on daemon shutdown
// AND on the crash/exit paths (see the uncaughtException + process "exit" handlers)
// so a daemon that dies hard can't orphan a live unauthenticated serve. Fork works
// cross-project-scope (verified: a sidecar in any cwd forks any session by id, and
// the fork inherits the PARENT's directory), so one instance suffices regardless of
// which project the fork lives in.
export let opencodeServerInstance: OpencodeServer | null = null;

/** Start (once) and await readiness of the fork sidecar. Returns the running server,
 *  or null when it can't be used (disabled by config, binary missing, or never became
 *  healthy) — callers then fall back honestly rather than claiming a fork happened. */
export async function ensureOpencodeServer(
  config: Config | null | undefined,
): Promise<OpencodeServer | null> {
  if (!isOpencodeServerEnabled(config)) return null;
  if (opencodeServerInstance?.running) return opencodeServerInstance;
  if (opencodeServerInstance?.binaryMissing) return null;
  if (!opencodeServerInstance) {
    opencodeServerInstance = new OpencodeServer({
      log,
      port: opencodeServerPort(config),
    });
    opencodeServerInstance.on("error", (err: Error) =>
      log(`[opencode-server] ${err.message}`),
    );
    opencodeServerInstance.on("binaryNotFound", (bin: string) =>
      log(
        `[opencode-server] "${bin}" not installed — opencode fork unavailable`,
      ),
    );
    // Idle self-teardown: drop the singleton so the NEXT fork lazily builds a fresh
    // one. ensureOpencodeServer already re-`start()`s a stopped-but-present instance,
    // but nulling keeps the lifecycle unambiguous (no stale state to reason about).
    opencodeServerInstance.on("idleStopped", () => {
      log(
        `[opencode-server] stopped after idle timeout — will respawn on next fork`,
      );
      opencodeServerInstance = null;
    });
  }
  if (opencodeServerInstance.running) return opencodeServerInstance;
  const srv = opencodeServerInstance;
  const ready = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 25_000);
    const done = (ok: boolean) => {
      clearTimeout(timer);
      resolve(ok);
    };
    srv.once("ready", () => done(true));
    srv.once("binaryNotFound", () => done(false));
    srv.once("closed", () => done(false));
    srv.start();
  });
  return ready && srv.running ? srv : null;
}

/** After forking an opencode session, its copied history is ALREADY in convex
 *  (advanceForkCopy copied it from the parent, keeping the parent's uuids). opencode's
 *  fork re-mints NEW message ids for that same content, so if the DB watcher re-synced
 *  them they'd land as DUPLICATE rows. Seed the synced-count past the copied history
 *  (+1 so even the boundary re-send of the last, already-finalized message is skipped);
 *  only genuinely new branch turns sync from here. */
export function seedOpencodeForkSyncBaseline(forkSessionId: string): number {
  try {
    const assembled = assembleOpencodeSession(forkSessionId);
    const count = assembled
      ? parseTranscriptFor("opencode", assembled).length
      : 0;
    const baseline = count + 1;
    opencodeSyncedCounts.set(forkSessionId, baseline);
    return baseline;
  } catch {
    /* leave unseeded — worst case the watcher re-forwards copies, never data loss */
    return 0;
  }
}

/**
 * Rebuild a conversation as an OpenCode session: create one through the serve
 * sidecar in `cwd` and append the whole (trimmed) history as a single `noReply`
 * user message. The message starts with the codecast import prefix, which the
 * opencode parser drops, so the watcher never syncs it back. Returns the real
 * `ses_` id `opencode -s` resumes, or null when the sidecar cannot run.
 */
export async function rebuildOpencodeSession(
  exportData: ExportResult,
  cwd: string | undefined,
): Promise<string | null> {
  const server = await ensureOpencodeServer(passHost().readConfig());
  if (!server) return null;
  const created = await server.createSession(
    exportData.conversation.title
      ? { title: exportData.conversation.title }
      : {},
    { directory: cwd },
  );
  const text = renderConversationHandoff(
    exportData,
    chooseClaudeAutoTrim(exportData),
  );
  await server.appendUserMessage(created.id, text, { directory: cwd });
  log(
    `[REMOTE] Rebuilt conversation ${exportData.conversation.id.slice(0, 12)} as opencode session ${created.id.slice(0, 12)} (${exportData.messages.length} msgs as one import message)`,
  );
  return created.id;
}

export async function processOpencodeSession(
  ...args: Parameters<typeof processOpencodeSessionPass>
): Promise<void> {
  return runTranscriptPass(args[0], opencodeDbPath(), () =>
    processOpencodeSessionPass(...args),
  );
}

async function processOpencodeSessionPass(
  sessionId: string,
  syncService: SyncService,
  userId: string,
  teamId: string | undefined,
  conversationCache: ConversationCache,
  retryQueue: RetryQueue,
  pendingMessages: PendingMessages,
  titleCache: TitleCache,
  updateStateCallback: () => void,
): Promise<void> {
  try {
    const ingest = await readTranscriptIngest({
      client: "opencode",
      file: opencodeDbPath(),
      sessionId,
      offset: 0,
    });
    if (ingest.metadata.sessionExists === false) {
      opencodeSyncedCounts.delete(sessionId);
      await transcriptWriter.prune(opencodeDbPath(), sessionId);
      return;
    }
    if (
      transcriptCountReplaced(ingest, opencodeSyncedCounts.get(sessionId) ?? 0)
    )
      opencodeSyncedCounts.delete(sessionId);
    const allMessages = ingest.messages;
    if (allMessages.length === 0) return;
    const cwd = ingest.metadata.cwd;
    if (transcriptOutOfScope("OpenCode", sessionId, cwd)) return;
    let conversationId = conversationCache[sessionId];

    if (!conversationId) {
      // A session spawned by another opencode session's task tool carries its
      // spawner in session.parent_id — nest it under the spawner as a subagent
      // (same contract as the codex native-review path). A task-tool child is
      // never the session a user launched, so it must not claim a started stub
      // (its cwd matches its parent's, which would collide with the cwd match).
      const lineage = ingest.metadata;

      // Bind a freshly launched opencode session to its pending started-tmux
      // conversation. opencode's session id never appears in the launched process
      // args (it starts as a bare `opencode` TUI and mints its own id), so — unlike
      // codex — the tmux-name match can't resolve; we bind by cwd via the project
      // map (resolveOpencodeSessionCwd), which is matchStartedConversation's cwd
      // fallback. If nothing matches, this is a fresh first-class session.
      let matchedStartedConversation: string | null = null;
      if (!lineage.parentSessionId && startedSessionTmux.size > 0 && cwd) {
        const startedOpencodeEntries = Array.from(
          startedSessionTmux.entries(),
        ).filter(([, entry]) => entry.agentType === "opencode");
        matchedStartedConversation = matchStartedConversation(
          startedOpencodeEntries,
          {
            tmuxSessionName: null,
            projectPath: cwd,
          },
        );
      }

      if (matchedStartedConversation) {
        conversationId = matchedStartedConversation;
        const tmuxEntry = startedSessionTmux.get(matchedStartedConversation);
        conversationCache[sessionId] = conversationId;
        passHost().saveConversationCache(conversationCache);
        const gitInfo = cwd ? await passHost().getGitInfo(cwd) : undefined;
        void passHost().pushSessionIdBinding(
          conversationId,
          sessionId,
          cwd || undefined,
          gitInfo?.repoRoot || gitInfo?.root,
          gitInfo?.remoteUrl,
        );
        if (tmuxEntry) {
          passHost().registerManagedStartedSession(
            conversationId,
            sessionId,
            tmuxEntry.tmuxSession,
          );
          if (tmuxEntry.sessionId && tmuxEntry.sessionId !== sessionId) {
            passHost().stopManagedSessionHeartbeat(tmuxEntry.sessionId);
          }
        }
        passHost().deleteStartedSession(matchedStartedConversation);
        log(
          `Linked opencode session ${sessionId} to started conversation ${conversationId.slice(0, 12)} via cwd ${cwd}`,
        );
      } else {
        const firstUserMessage = allMessages.find((m) => m.role === "user");
        const title = firstUserMessage
          ? ingestMessageTitle(firstUserMessage)
          : undefined;
        const parentConversationId = lineage.parentSessionId
          ? conversationCache[lineage.parentSessionId]
          : undefined;
        if (lineage.parentSessionId && !parentConversationId) {
          // Parent hasn't synced yet (backfill order is arbitrary) — link when it does.
          pendingNativeParents.set(sessionId, {
            parentSessionId: lineage.parentSessionId,
            description: lineage.agentName,
          });
        }
        try {
          const finishCreate = captureTranscriptMapping(
            sessionId,
            conversationCache,
          );
          conversationId = await syncService.createConversation({
            userId,
            teamId,
            sessionId,
            agentType: "opencode",
            projectPath: cwd,
            slug: undefined,
            title,
            startedAt: allMessages[0]?.timestamp,
            parentMessageUuid: undefined,
            parentConversationId,
            isSubagent: lineage.parentSessionId ? true : undefined,
            subagentDescription: parentConversationId
              ? lineage.agentName
              : undefined,
            gitInfo: cwd ? await passHost().getGitInfo(cwd) : undefined,
          });
          conversationId = finishCreate(conversationId);
        } catch (err) {
          if (
            err instanceof AuthExpiredError &&
            passHost().handleAuthFailure()
          ) {
            transcriptRetryOwners.defer(opencodeDbPath(), sessionId);
            log("⚠️  Authentication expired - sync paused");
            return;
          }
          throw err;
        }
        conversationCache[sessionId] = conversationId;
        passHost().saveConversationCache(conversationCache);
        log(
          `Created conversation ${conversationId} for opencode session ${sessionId}${parentConversationId ? ` (subagent of ${parentConversationId.slice(0, 12)})` : ""}`,
        );
        if (
          !(await flushPendingTranscript(
            pendingMessages,
            sessionId,
            conversationId,
            conversationCache,
            syncService,
          ))
        )
          return;
      }
    }

    // Upsert-based delta: re-send the last already-synced message (its body may have
    // grown as parts streamed in) plus everything new. addMessages patches by uuid.
    const prevCount = opencodeSyncedCounts.get(sessionId) ?? 0;
    const committedCount = Math.min(
      allMessages.length,
      Math.max(0, prevCount - 1) + TRANSCRIPT_PENDING_ROWS,
    );
    const toSync = allMessages.slice(
      Math.max(0, prevCount - 1),
      committedCount,
    );
    if (toSync.length > 0) {
      const batchResult = await transcriptWriter.syncMessages(
        toSync,
        conversationId,
        syncService,
        retryQueue,
        pendingMessages,
        sessionId,
        conversationCache,
      );
      if (batchResult.authExpired) {
        log("⚠️  Authentication expired - sync paused");
        return;
      }
      if (!batchResult.accepted && !batchResult.conversationNotFound) return;
      if (batchResult.conversationNotFound) {
        if (conversationCache[sessionId] !== conversationId) return;
        log(
          `Conversation ${conversationId} not found, invalidating opencode cache`,
        );
        delete conversationCache[sessionId];
        passHost().saveConversationCache(conversationCache);
        opencodeSyncedCounts.delete(sessionId);
        return;
      }
    }
    await commitTranscriptIngest(
      ingest,
      sessionId,
      conversationId,
      conversationCache,
      () => {
        opencodeSyncedCounts.set(sessionId, committedCount);
      },
      [sessionId],
      undefined,
      toSync,
    );
    if (committedCount < allMessages.length) transcriptRetries.add(sessionId);

    // This session may be the parent a task-tool child synced ahead of.
    await linkPendingNativeChildren(
      sessionId,
      conversationId,
      syncService,
      conversationCache,
    );

    // Title: opencode names the session in its meta (info.title); mirror it.
    try {
      const metaTitle = ingest.metadata.title;
      if (metaTitle && titleCache[sessionId] !== metaTitle) {
        await syncService.updateTitle(conversationId, metaTitle);
        titleCache[sessionId] = metaTitle;
        saveTitleCache(titleCache);
      }
    } catch {}

    // Status is transcript-driven (opencode panes aren't classifiable and reconcile
    // defers on them): the newest message tells us working vs turn-complete, so this
    // fires the idle flip that routes the session into needs-input when its turn ends.
    if (conversationId && !appServerConversations.has(conversationId)) {
      const turn = ingest.metadata.turn;
      passHost().sendAgentStatus(
        syncService,
        conversationId,
        sessionId,
        turn === "idle" ? resolveTurnEndStatus(sessionId, null) : "working",
      );
    }

    syncStats.messagesSynced += toSync.length;
    syncStats.sessionsActive.add(sessionId);
    passHost().tryRegisterSessionProcess(sessionId, "opencode");
    updateStateCallback();
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logTranscriptFailure(
      `Error processing opencode session ${sessionId}`,
      errMsg,
    );
    throw err;
  }
}

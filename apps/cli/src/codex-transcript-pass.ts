import * as fs from "fs";
import * as path from "path";
import {
  ingestIdentity,
  sameIngestFile,
  readTranscriptIngest,
  ingestMessageTitle,
} from "./workers/ingest-client.js";
import {
  extractCodexCwd,
  isCodexProgramLaunch,
  codexLaunchFlags,
} from "./codexSessionMeta.js";
import { readCodexSessionMetaHeadAsync } from "./transcriptWindow.js";
import {
  runTranscriptPass,
  ingestStat,
  transcriptOutOfScope,
  assertTranscriptReadGeneration,
  commitTranscriptIngest,
  continueSyncPass,
  captureTranscriptMapping,
  flushPendingTranscript,
  transcriptRetryOwners,
  refuseTranscript,
  retainPendingTranscript,
  transcriptWriter,
  transcriptRetries,
} from "./transcript-pass-support.js";
import {
  type SyncService,
  type CreateConversationParams,
  AuthExpiredError,
} from "./syncService.js";
import type { ConversationCache } from "./daemon-commands/dependencies.js";
import type { RetryQueue } from "@codecast/transcript-ingest/retry-queue";
import {
  type PendingMessages,
  codexModelPositions,
  persistedAppServerThreads,
  appServerThreads,
  startedSessionTmux,
  syncStats,
  appServerConversations,
} from "./transcript-pass-state.js";
import { type TitleCache, saveTitleCache } from "./titleCache.js";
import { getPosition, setPosition } from "./positionTracker.js";
import { log, logTranscriptFailure } from "./daemon-log.js";
import { checkTranscriptDeadline } from "./workers/ingestDeadline.js";
import { markSynced } from "./syncLedger.js";
import {
  resolveSpawnerConversation,
  pendingNativeParents,
  spawnLinkAttempts,
  linkPendingNativeChildren,
  scheduleCodexReviewRetirement,
  trackTmuxSpawns,
  maybeRetrySpawnLink,
} from "./spawn-links.js";
import { matchStartedStub, adoptStartedStub } from "./started-stub-adoption.js";
import { subagentPromptParent } from "./agentPromptOrigin.js";
import { triggerRunTaskId } from "./taskScheduler.js";
import { headlessRunStaysOutOfInbox } from "./headlessRuns.js";
import { isSessionRefusal } from "./session-refusal.js";
import { passHost } from "./transcript-pass-host.js";

// A rollout's cwd never changes, so memoize it per file once its head records it.
const codexRolloutCwdCache = new Map<
  string,
  { identity: ReturnType<typeof ingestIdentity>; cwd: string }
>();

function knownCodexRolloutCwd(
  filePath: string,
  identity: ReturnType<typeof ingestIdentity>,
): string | undefined {
  const entry = codexRolloutCwdCache.get(filePath);
  return entry && sameIngestFile(entry.identity, identity)
    ? entry.cwd
    : undefined;
}

export async function codexRolloutCwd(
  filePath: string,
): Promise<string | undefined> {
  const identity = ingestIdentity(await fs.promises.stat(filePath));
  const known = knownCodexRolloutCwd(filePath, identity);
  if (known !== undefined) return known;
  const cwd = extractCodexCwd(await readCodexSessionMetaHeadAsync(filePath));
  if (cwd) codexRolloutCwdCache.set(filePath, { identity, cwd });
  return cwd;
}

export async function processCodexSession(
  ...args: Parameters<typeof processCodexSessionPass>
): Promise<void> {
  return runTranscriptPass(args[1], path.resolve(args[0]), () =>
    processCodexSessionPass(...args),
  );
}

async function processCodexSessionPass(
  filePath: string,
  sessionId: string,
  syncService: SyncService,
  userId: string,
  teamId: string | undefined,
  conversationCache: ConversationCache,
  retryQueue: RetryQueue,
  pendingMessages: PendingMessages,
  titleCache: TitleCache,
  updateStateCallback: () => void,
  continuationDepth: number = 0,
): Promise<void> {
  const stats = await ingestStat(
    filePath,
    getPosition(filePath),
    "codex",
    sessionId,
  );
  if (!stats || stats.size <= stats.lastPosition) return;
  const lastPosition = stats.lastPosition;
  const knownCwd = knownCodexRolloutCwd(filePath, stats.identity);
  if (knownCwd && transcriptOutOfScope("Codex", sessionId, knownCwd)) return;

  try {
    // Windowed like claude ingest: one pass per window, continuation below.
    const cachedModel = codexModelPositions.get(filePath);
    const ingest = await readTranscriptIngest({
      client: "codex",
      file: filePath,
      sessionId,
      offset: lastPosition,
      model: cachedModel?.model,
      modelKnown: cachedModel?.offset === lastPosition,
    });
    assertTranscriptReadGeneration(ingest, stats.identity);
    const { messages, bytesConsumed, metadata } = ingest;
    if (!bytesConsumed) return;
    const sessionMetaHead = metadata.appServerHead ?? "";
    for (const warning of metadata.warnings)
      log(
        `Transcript metadata ${sessionId}: ${warning}`,
        passHost().transcriptWarningLevel(warning),
      );
    const persistedAppServerThreadIds = new Set(
      [...persistedAppServerThreads.values()].map((record) => record.threadId),
    );
    if (
      passHost().isAppServerOwnedCodexTranscript(
        sessionId,
        sessionMetaHead,
        new Set(appServerThreads.keys()),
        persistedAppServerThreadIds,
        pendingAppServerForkParents,
      )
    ) {
      checkTranscriptDeadline();
      setPosition(filePath, stats.size);
      markSynced(filePath, stats.size, 0);
      log(`Skipping app-server-managed Codex transcript ${sessionId}`);
      return;
    }
    // The ingest reads the folder from the head of the rollout, whichever
    // window this pass holds.
    if (metadata.cwd)
      codexRolloutCwdCache.set(filePath, {
        identity: stats.identity,
        cwd: metadata.cwd,
      });
    if (transcriptOutOfScope("Codex", sessionId, metadata.cwd)) return;
    const codexMetadata = metadata.codex;
    const nativeParentSessionId = codexMetadata?.parentThreadId;
    codexModelPositions.set(filePath, {
      offset: lastPosition + bytesConsumed,
      model: ingest.model,
    });

    // Collapse Codex's per-resume fork chain into one conversation: every fork of a logical
    // session embeds its lineage back to a common root, so we key the conversation off that
    // root. We register BOTH the live fork id and the root so future forks collapse here and
    // lookups by the live session id (inject/status/kill) keep resolving.
    const forkRoot = metadata.forkRoot;
    const lineageKeys =
      forkRoot && forkRoot !== sessionId ? [sessionId, forkRoot] : [sessionId];
    const setConversationCache = (cid: string): void => {
      let changed = false;
      for (const k of lineageKeys) {
        if (conversationCache[k] !== cid) {
          conversationCache[k] = cid;
          changed = true;
        }
      }
      if (changed) passHost().saveConversationCache(conversationCache);
    };
    const clearConversationCache = (): void => {
      let changed = false;
      for (const k of lineageKeys) {
        if (k in conversationCache && conversationCache[k] === conversationId) {
          delete conversationCache[k];
          changed = true;
        }
      }
      if (changed) passHost().saveConversationCache(conversationCache);
    };

    // Prefer the lineage root's conversation over a per-fork entry: the root is the
    // canonical conversation with the full history, so a fork that was previously (under
    // the old bug) synced into its own conversation heals back onto the root here, and its
    // stale per-fork id is re-pointed below. The orphaned duplicate row no longer receives
    // updates (clean it up separately).
    let conversationId =
      (forkRoot ? conversationCache[forkRoot] : undefined) ??
      conversationCache[sessionId];
    // Mirror the resolved conversation onto both the live fork id and the lineage root.
    if (conversationId) setConversationCache(conversationId);

    if (conversationId) {
      const summaryTitle = metadata.summaryTitle;
      if (summaryTitle && titleCache[sessionId] !== summaryTitle) {
        try {
          await syncService.updateAgentTitle(conversationId, summaryTitle);
          titleCache[sessionId] = summaryTitle;
          saveTitleCache(titleCache);
          log(`Updated title for Codex session ${sessionId}: ${summaryTitle}`);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          log(`Failed to update title: ${errMsg}`);
        }
      }
    }

    if (messages.length === 0) {
      // Name the spawner while the child still runs; creation waits for the
      // first message, and a fast failing `codex exec` is gone by then.
      if (!conversationId && !nativeParentSessionId) {
        await resolveSpawnerConversation(
          filePath,
          sessionId,
          "codex",
          conversationCache,
        ).catch(() => null);
      }
      await commitTranscriptIngest(
        ingest,
        sessionId,
        conversationId,
        conversationCache,
        () => {
          setPosition(filePath, lastPosition + bytesConsumed);
        },
        lineageKeys,
      );
      await continueSyncPass(
        lastPosition,
        bytesConsumed,
        stats.size,
        continuationDepth,
        () =>
          processCodexSessionPass(
            filePath,
            sessionId,
            syncService,
            userId,
            teamId,
            conversationCache,
            retryQueue,
            pendingMessages,
            titleCache,
            updateStateCallback,
            continuationDepth + 1,
          ),
      );
      return;
    }

    if (!conversationId) {
      let createParams: CreateConversationParams | undefined;
      try {
        const projectPath = metadata.cwd;
        const firstMessageTimestamp = messages[0]?.timestamp;
        const matchedStartedConversation =
          (await matchStartedStub("codex", sessionId, projectPath))
            ?.conversationId ?? null;

        if (matchedStartedConversation) {
          const tmuxEntry = startedSessionTmux.get(matchedStartedConversation);
          conversationId = await adoptStartedStub(
            "codex",
            matchedStartedConversation,
            sessionId,
            projectPath,
            conversationCache,
          );
          setConversationCache(conversationId);
          if (tmuxEntry)
            passHost().startCodexPermissionPoller(
              sessionId,
              tmuxEntry.tmuxSession,
            );
        } else {
          const firstUserMessage = messages.find((msg) => msg.role === "user");
          const title = firstUserMessage
            ? ingestMessageTitle(firstUserMessage)
            : undefined;

          // A codex session spawned by another session's Bash tool (`codex
          // exec`) nests under its spawner as a subagent instead of surfacing
          // as a loose first-class card. Only fresh, unmatched sessions get
          // here — started stubs and forks resolved above stay first-class.
          let parentConversationId = nativeParentSessionId
            ? conversationCache[nativeParentSessionId]
            : firstUserMessage &&
              subagentPromptParent(
                firstUserMessage.content,
                new Set([
                  ...Object.values(conversationCache),
                  ...persistedAppServerThreads.keys(),
                ]),
              );
          if (nativeParentSessionId) {
            if (parentConversationId) {
              log(
                `Detected native Codex review ${sessionId.slice(0, 8)} -> wrapper ${nativeParentSessionId.slice(0, 8)}`,
              );
            } else {
              pendingNativeParents.set(sessionId, {
                parentSessionId: nativeParentSessionId,
                description: "review",
              });
            }
          } else if (!parentConversationId) {
            try {
              const spawnerConvId = await resolveSpawnerConversation(
                filePath,
                sessionId,
                "codex",
                conversationCache,
              );
              if (spawnerConvId) {
                parentConversationId = spawnerConvId;
                log(
                  `Detected spawned codex session ${sessionId.slice(0, 8)} -> parent ${spawnerConvId.slice(0, 12)} via process ancestry`,
                );
              }
            } catch {}
            if (!parentConversationId) spawnLinkAttempts.set(sessionId, 1);
          }

          const finishCreate = captureTranscriptMapping(
            sessionId,
            conversationCache,
            lineageKeys,
          );
          const agentTaskId = triggerRunTaskId(
            sessionId,
            firstUserMessage?.content,
          );
          createParams = {
            userId,
            teamId,
            sessionId,
            agentType: "codex",
            agentTaskId,
            projectPath,
            slug: undefined,
            title,
            startedAt: firstMessageTimestamp,
            parentMessageUuid: undefined,
            parentConversationId,
            // A headless run (`codex exec`) whose spawner nobody could name is
            // still no inbox card (headlessRuns.ts); a later pass can link it.
            isSubagent:
              !!nativeParentSessionId ||
              !!parentConversationId ||
              headlessRunStaysOutOfInbox({
                headless: isCodexProgramLaunch(codexMetadata),
                triggerRun: !!agentTaskId,
              }) ||
              undefined,
            // The mark the claude path stamps for `claude -p`.
            cliFlags: codexLaunchFlags(codexMetadata),
            // Same stamp as the claude path: without it every codex session
            // keys on its cwd, so a linked worktree under ~/.codex/worktrees
            // never folds into its checkout and the sharing page lists one row
            // per worktree.
            gitInfo: projectPath
              ? await passHost().getGitInfo(projectPath)
              : undefined,
          };
          conversationId = await syncService.createConversation(createParams);
          conversationId = finishCreate(conversationId);
          setConversationCache(conversationId);
          await linkPendingNativeChildren(
            sessionId,
            conversationId,
            syncService,
            conversationCache,
          );
          log(
            `Created conversation ${conversationId} for Codex session ${sessionId}${forkRoot && forkRoot !== sessionId ? ` (lineage root ${forkRoot.slice(0, 8)})` : ""}`,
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
        }
      } catch (err) {
        if (err instanceof AuthExpiredError) {
          if (passHost().handleAuthFailure()) {
            transcriptRetryOwners.defer(path.resolve(filePath), sessionId);
            log("⚠️  Authentication expired - sync paused");
            return;
          }
          // Let it fall through to retry queue
        }

        const errMsg = err instanceof Error ? err.message : String(err);
        if (isSessionRefusal(errMsg))
          return refuseTranscript(
            ingest,
            pendingMessages,
            sessionId,
            conversationCache,
            () => setPosition(filePath, lastPosition + bytesConsumed),
            errMsg,
          );
        log(
          `Failed to create Codex conversation, queueing for retry: ${errMsg}`,
        );

        await retainPendingTranscript(
          pendingMessages,
          sessionId,
          messages,
          filePath,
          lastPosition + bytesConsumed,
        );

        if (createParams) {
          transcriptWriter.queueConversation(
            retryQueue,
            createParams as unknown as Record<string, unknown>,
            errMsg,
          );
          return;
        }

        const firstMsgTimestamp = messages[0]?.timestamp;
        const firstUserMessage = messages.find((msg) => msg.role === "user");
        const title = firstUserMessage
          ? ingestMessageTitle(firstUserMessage)
          : undefined;

        transcriptWriter.queueConversation(
          retryQueue,
          {
            userId,
            teamId,
            sessionId,
            agentType: "codex",
            title,
            startedAt: firstMsgTimestamp,
          },
          errMsg,
        );

        return;
      }
    }

    const batchResult = await transcriptWriter.syncMessages(
      messages,
      conversationId,
      syncService,
      retryQueue,
      pendingMessages,
      sessionId,
      conversationCache,
      lineageKeys,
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
      clearConversationCache();

      const firstMsgTimestamp = messages[0]?.timestamp;
      const firstUserMessage = messages.find((msg) => msg.role === "user");
      const title = firstUserMessage
        ? ingestMessageTitle(firstUserMessage)
        : undefined;

      try {
        const finishCreate = captureTranscriptMapping(
          sessionId,
          conversationCache,
          lineageKeys,
        );
        conversationId = await syncService.createConversation({
          userId,
          teamId,
          sessionId,
          agentType: "codex",
          title,
          startedAt: firstMsgTimestamp,
        });
        conversationId = finishCreate(conversationId);
        setConversationCache(conversationId);
        log(
          `Recreated conversation ${conversationId} for Codex session ${sessionId}`,
        );

        const retryResult = await transcriptWriter.syncMessages(
          messages,
          conversationId,
          syncService,
          retryQueue,
          pendingMessages,
          sessionId,
          conversationCache,
          lineageKeys,
        );
        if (!retryResult.accepted) return;
      } catch (retryErr) {
        const retryErrMsg =
          retryErr instanceof Error ? retryErr.message : String(retryErr);
        transcriptRetries.add(sessionId);
        log(
          `Failed to recreate Codex conversation and add messages: ${retryErrMsg}`,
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
        setPosition(filePath, lastPosition + bytesConsumed);
        markSynced(
          filePath,
          lastPosition + bytesConsumed,
          messages.length,
          conversationId,
        );
      },
      lineageKeys,
    );
    log(`Synced ${messages.length} Codex messages for session ${sessionId}`);
    syncStats.messagesSynced += messages.length;
    syncStats.sessionsActive.add(sessionId);
    passHost().tryRegisterSessionProcess(sessionId, "codex");

    if (conversationId) {
      await linkPendingNativeChildren(
        sessionId,
        conversationId,
        syncService,
        conversationCache,
      );
      // The completed-review predicates need the review's full event history, but
      // newContent is only the bytes since the last sync position — a live-watched
      // review delivers exited_review_mode and task_complete in different chunks.
      // Once the terminal task_complete shows up, judge against the whole transcript.
      if (metadata.completedReview) {
        scheduleCodexReviewRetirement(
          filePath,
          sessionId,
          conversationId,
          syncService,
        );
      }
    }

    await trackTmuxSpawns(
      messages,
      conversationId,
      syncService,
      conversationCache,
    );

    // Spawned-child link that failed at creation (child process not visible
    // yet) — bounded retries on later passes, no-op once resolved or exhausted.
    if (conversationId && spawnLinkAttempts.has(sessionId)) {
      maybeRetrySpawnLink(
        filePath,
        sessionId,
        "codex",
        conversationId,
        syncService,
        conversationCache,
      ).catch(() => {});
    }

    // A thread recorded before the daemon marked interactive launches gains the mark its head shows (interactiveMark.ts).
    if (conversationId)
      void import("./interactiveMark.js").then(({ healInteractiveMark }) =>
        healInteractiveMark(
          (id) => syncService.markInteractive(id),
          conversationId,
          codexLaunchFlags(codexMetadata),
          log,
        ),
      );

    // Agent status tracking for Codex sessions (skip if managed by app-server)
    if (conversationId && !appServerConversations.has(conversationId)) {
      passHost().sendAgentStatus(
        syncService,
        conversationId,
        sessionId,
        "working",
      );
    }

    updateStateCallback();

    await continueSyncPass(
      lastPosition,
      bytesConsumed,
      stats.size,
      continuationDepth,
      () =>
        processCodexSessionPass(
          filePath,
          sessionId,
          syncService,
          userId,
          teamId,
          conversationCache,
          retryQueue,
          pendingMessages,
          titleCache,
          updateStateCallback,
          continuationDepth + 1,
        ),
    );
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logTranscriptFailure(
      `Error processing Codex session file ${filePath}`,
      errMsg,
    );
    throw err;
  }
}

const pendingAppServerForkParents = new Set<string>();

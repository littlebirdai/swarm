import * as path from "path";
import { VersionedObservationSet } from "./versionedObservationSet.js";
import {
  runTranscriptPass,
  ingestStat,
  assertTranscriptReadGeneration,
  commitTranscriptIngest,
  continueSyncPass,
  flushPendingTranscript,
  transcriptRetryOwners,
  refuseTranscript,
  retainPendingTranscript,
  transcriptWriter,
  noteTranscriptFailure,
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
  bakImageRecoveryDone,
  planHandoffChildren,
  pendingSubagentParents,
  subagentDescriptions,
  syncStats,
} from "./transcript-pass-state.js";
import { type TitleCache, saveTitleCache } from "./titleCache.js";
import { getPosition, setPosition } from "./positionTracker.js";
import {
  noteSubagentActivity,
  subagentParentSessionFromPath,
  subagentFinish,
} from "./subagent-links.js";
import { getSyncRecord, updateSyncRecord, markSynced } from "./syncLedger.js";
import {
  readTranscriptIngest,
  ingestMessageTitle,
  ingestRecord,
} from "./workers/ingest-client.js";
import { log, logTranscriptFailure } from "./daemon-log.js";
import { handoffParentSessionId, linkPlanHandoffChild } from "./planHandoff.js";
import { pickProjectPath } from "./projectPathResolver.js";
import { matchStartedStub, adoptStartedStub } from "./started-stub-adoption.js";
import { isForkArtifactSessionId } from "./resumeCommand.js";
import { checkTranscriptDeadline } from "./workers/ingestDeadline.js";
import {
  createClaudeTranscriptConversation,
  syncClaudePlanTools,
  recreateClaudeTranscriptConversation,
  noteClaudeTurnStatus,
} from "./claude-transcript-steps.js";
import { isSessionRefusal } from "./session-refusal.js";
import {
  spawnLinkAttempts,
  maybeRetrySpawnLink,
  teamLinkDone,
  maybeLinkTeamSpawn,
  trackTmuxSpawns,
} from "./spawn-links.js";
import { passHost } from "./transcript-pass-host.js";

const permissionJustResolved = new VersionedObservationSet<string>();

export async function processSessionFile(
  ...args: Parameters<typeof processSessionFilePass>
): Promise<void> {
  return runTranscriptPass(args[1], path.resolve(args[0]), () =>
    processSessionFilePass(...args),
  );
}

async function processSessionFilePass(
  filePath: string,
  sessionId: string,
  projectPath: string,
  syncService: SyncService,
  userId: string,
  teamId: string | undefined,
  conversationCache: ConversationCache,
  retryQueue: RetryQueue,
  pendingMessages: PendingMessages,
  titleCache: TitleCache,
  updateStateCallback: () => void,
  parentConversationId?: string,
  overrideAgentType?: "claude_code",
  continuationDepth: number = 0,
): Promise<void> {
  const isSubagent = filePath.split(path.sep).includes("subagents");
  const passStartedAt = Date.now();
  const stats = await ingestStat(
    filePath,
    getPosition(filePath),
    "claude",
    sessionId,
  );
  if (!stats) return;
  const lastPosition = stats.lastPosition;
  // New bytes in a subagent transcript mean its parent has a live child inside
  // its pane's process tree. Recorded here because this is where every append
  // arrives; read by the hibernation policy, which must not park that parent.
  if (isSubagent && stats.size > lastPosition) noteSubagentActivity(filePath);

  if (stats.size <= lastPosition) {
    // Nothing new to read, but the watchdog uses sync-ledger.json (NOT
    // positions.json) to decide which files are "stale". shouldTreatClaudeFileAsStale
    // flags a file when mtime > lastSyncedAt, so a file whose mtime was TOUCHED
    // without any bytes appended (compact-in-place, a `touch`, clock skew) used to
    // re-detect as stale every 5-min watchdog pass forever — burning event-loop time
    // and head-of-line-blocking incoming Convex commands (start_session etc.). The
    // old heal only ran when the position MOVED, so an mtime-only touch never
    // advanced the baseline. Advance lastSyncedAt (and lastSyncedPosition to the read
    // position) on EVERY no-op pass so the touch isn't re-flagged. We confirmed
    // size <= position here, so there is genuinely no unsynced tail — this can't mask
    // real content. Merge (not markSynced) so messageCount/conversationId aren't
    // clobbered to zero.
    const existing = getSyncRecord(filePath);
    const knownConvId = conversationCache[sessionId];
    updateSyncRecord(filePath, {
      lastSyncedAt: Date.now(),
      lastSyncedPosition: Math.max(
        existing?.lastSyncedPosition ?? 0,
        lastPosition,
      ),
      ...(knownConvId ? { conversationId: knownConvId } : {}),
    });
    return;
  }

  try {
    // One SYNC_BYTES_PER_PASS window of complete lines, so a large backlog
    // drains in bounded, convergent steps (see constant above) rather than
    // one giant batch. A trailing partial line (a large entry still being
    // written) is left for the next pass.
    const ingest = await readTranscriptIngest({
      client: "claude",
      file: filePath,
      sessionId,
      offset: lastPosition,
      recoverBackup: !bakImageRecoveryDone.has(filePath),
    });
    assertTranscriptReadGeneration(ingest, stats.identity);
    const { bytesConsumed, metadata } = ingest;
    if (!bytesConsumed) return;
    let messages = ingest.messages;
    const permissionObservation = permissionJustResolved.capture(sessionId);
    const suppressPermissionResponses = permissionObservation !== undefined;
    for (const warning of metadata.warnings)
      log(
        `Transcript metadata ${sessionId}: ${warning}`,
        passHost().transcriptWarningLevel(warning),
      );
    // A subagent by where its file sits (subagents/) or by its own records (a
    // sidechain written beside top-level sessions); the parent comes from the
    // same two places. Every create below keys off these, never the path alone.
    const subagentTranscript = isSubagent || !!metadata.sidechain;
    const subagentParent =
      subagentParentSessionFromPath(filePath) ??
      metadata.sidechain?.parentSessionId;

    if (suppressPermissionResponses) {
      const before = messages.length;
      messages = messages.filter(
        (m) => !(m.role === "user" && /^[yn]$/i.test(m.content?.trim())),
      );
      if (messages.length < before) {
        log(
          `Filtered ${before - messages.length} permission response message(s) for session ${sessionId.slice(0, 8)}`,
        );
      }
    }

    let conversationId = conversationCache[sessionId];

    // Check for summary title using the already-read new chunk + small tail read
    if (conversationId) {
      const summaryTitle = metadata.summaryTitle;
      if (summaryTitle && titleCache[sessionId] !== summaryTitle) {
        try {
          await syncService.updateAgentTitle(conversationId, summaryTitle);
          titleCache[sessionId] = summaryTitle;
          saveTitleCache(titleCache);
          log(`Updated title for session ${sessionId}: ${summaryTitle}`);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          log(`Failed to update title: ${errMsg}`);
        }
      }

      if (!planHandoffChecked.has(sessionId)) {
        planHandoffChecked.add(sessionId);
        const userMsgs = metadata.headMessages ?? [];
        for (const msg of userMsgs) {
          if (!msg.content) continue;
          const parentSessionId = handoffParentSessionId(
            msg.content,
            sessionId,
          );
          if (parentSessionId !== null) {
            if (parentSessionId) {
              const parentConvId = conversationCache[parentSessionId];
              if (
                parentConvId &&
                linkPlanHandoffChild(
                  planHandoffChildren,
                  parentConvId,
                  conversationId,
                )
              ) {
                try {
                  await syncService.linkPlanHandoff(
                    parentConvId,
                    conversationId,
                  );
                  log(
                    `Retroactive plan handoff: linked ${sessionId.slice(0, 8)} -> parent ${parentSessionId.slice(0, 8)}`,
                  );
                } catch (err) {
                  log(
                    `Failed retroactive plan handoff link: ${err instanceof Error ? err.message : String(err)}`,
                  );
                }
              }
            }
            break;
          }
        }
      }
    }

    if (messages.length === 0) {
      await commitTranscriptIngest(
        ingest,
        sessionId,
        conversationId,
        conversationCache,
        () => {
          setPosition(filePath, lastPosition + bytesConsumed);
          if (metadata.backupAttempted) bakImageRecoveryDone.add(filePath);
          permissionJustResolved.consume(sessionId, permissionObservation);
        },
      );
      if (isSubagent)
        void subagentFinish.noteGrowth(filePath, conversationId, syncService);
      await continueSyncPass(
        lastPosition,
        bytesConsumed,
        stats.size,
        continuationDepth,
        () =>
          processSessionFilePass(
            filePath,
            sessionId,
            projectPath,
            syncService,
            userId,
            teamId,
            conversationCache,
            retryQueue,
            pendingMessages,
            titleCache,
            updateStateCallback,
            parentConversationId,
            overrideAgentType,
            continuationDepth + 1,
          ),
      );
      return;
    }

    // The transcript taking new messages is the live session, so the first
    // batch this daemon run syncs for it asserts the server binding once. That
    // heals a conversation a rebuild left pointing at a dead uuid, which no
    // later step would ever notice (message sync is keyed by conversation id).
    if (conversationId && !sessionBindingAsserted.has(sessionId)) {
      sessionBindingAsserted.add(sessionId);
      void passHost().pushSessionIdBinding(conversationId, sessionId);
    }

    if (!conversationId) {
      // The exact params the direct create attempts, kept for the catch block: a
      // failed create must retry with THIS object, not a rebuilt reduced one.
      const createAttempt: { params: CreateConversationParams | null } = {
        params: null,
      };
      try {
        const slug = metadata.slug;
        const parentMessageUuid = metadata.parentUuid;
        const firstMessageTimestamp = messages[0]?.timestamp;
        const dirName = path.basename(path.dirname(filePath));
        const decodedPath = dirName
          ? passHost().decodeProjectDirName(dirName)
          : undefined;
        const actualProjectPath = pickProjectPath({
          decodedSlugPath: decodedPath || projectPath,
          recordedCwd: metadata.cwd,
          home: process.env.HOME,
        });
        const gitInfo = await passHost().transcriptGitInfo(
          actualProjectPath,
          sessionId,
        );

        const firstUserMessage = messages.find((msg) => msg.role === "user");
        const title = firstUserMessage
          ? ingestMessageTitle(firstUserMessage)
          : undefined;

        // Detect parent conversation from file path (subagents/) or content (plan handoff)
        let isPlanHandoff = false;
        if (!parentConversationId) {
          const parentSessionId = subagentParent;
          if (parentSessionId && conversationCache[parentSessionId]) {
            parentConversationId = conversationCache[parentSessionId];
            log(
              `Detected subagent parent for ${sessionId}: ${parentConversationId}`,
            );
          } else if (parentSessionId) {
            pendingSubagentParents.set(sessionId, parentSessionId);
            log(
              `Subagent ${sessionId} parent ${parentSessionId} not cached yet, queued for linking`,
            );
          }
        }
        if (!parentConversationId) {
          const userMessages = messages
            .filter((msg) => msg.role === "user")
            .slice(0, 3);
          for (const msg of userMessages) {
            const parentSessionId = ingestRecord(msg)?.handoffParent;
            if (parentSessionId !== undefined) {
              if (parentSessionId) {
                if (conversationCache[parentSessionId]) {
                  parentConversationId = conversationCache[parentSessionId];
                  isPlanHandoff = true;
                  log(
                    `Detected plan handoff parent for ${sessionId}: ${parentConversationId} (from ${parentSessionId})`,
                  );
                }
              }
              break;
            }
          }
        }

        if (!conversationId) {
          const freshCache = passHost().readConversationCache();
          if (freshCache[sessionId]) {
            conversationId = freshCache[sessionId];
            conversationCache[sessionId] = conversationId;
            log(
              `Session ${sessionId.slice(0, 8)} already linked to ${conversationId.slice(0, 12)} by background discovery, skipping match`,
            );
          }
        }

        let matchedStartedConversation: string | null = null;
        if (!conversationId && !subagentTranscript && !parentConversationId) {
          matchedStartedConversation =
            (await matchStartedStub("claude", sessionId, actualProjectPath))
              ?.conversationId ?? null;
        }

        // Re-check after async gap: discoverAndLinkSession may have linked during findSessionProcess/findTmuxPaneForTty
        if (!conversationId && conversationCache[sessionId]) {
          conversationId = conversationCache[sessionId];
          matchedStartedConversation = null;
          log(
            `Session ${sessionId.slice(0, 8)} already linked to ${conversationId.slice(0, 12)} by discovery (post-async), skipping match/create`,
          );
        }

        if (conversationId) {
          // Already linked by background discovery — skip matching and creation
        } else if (matchedStartedConversation) {
          conversationId = await adoptStartedStub(
            "claude",
            matchedStartedConversation,
            sessionId,
            actualProjectPath,
            conversationCache,
            gitInfo,
          );
          if (parentConversationId) {
            syncService
              .linkSessions(
                parentConversationId,
                conversationId,
                subagentDescriptions.get(sessionId),
              )
              .then(() => {
                log(
                  `Linked started conversation ${conversationId.slice(0, 12)} to parent ${parentConversationId!.slice(0, 12)}`,
                );
              })
              .catch((err) => {
                log(`Failed to link started conversation to parent: ${err}`);
              });
          }
        } else if (isForkArtifactSessionId(sessionId)) {
          // A forked-* JSONL with no conversation mapping is a reconstitution
          // artifact whose binding moved to its UUID copy (see
          // removeForkArtifactJsonl). Minting a conversation here creates a
          // frozen doppelgänger that receives input but never output. Skip it,
          // and advance position + ledger so the stale-file scan doesn't
          // re-detect the file forever.
          checkTranscriptDeadline();
          setPosition(filePath, stats.size);
          markSynced(filePath, stats.size, 0);
          log(
            `Skipped conversation creation for fork artifact ${sessionId.slice(0, 28)} (${filePath})`,
          );
          return;
        } else {
          const created = await createClaudeTranscriptConversation(
            {
              filePath,
              sessionId,
              syncService,
              userId,
              teamId,
              conversationCache,
              metadata,
              subagentTranscript,
              subagentParent,
              isSubagent,
              isPlanHandoff,
              parentConversationId,
              parentMessageUuid,
              overrideAgentType,
              actualProjectPath,
              slug,
              title,
              firstMessageTimestamp,
              gitInfo,
            },
            (params) => {
              createAttempt.params = params;
            },
          );
          conversationId = created.conversationId;
          parentConversationId = created.parentConversationId;
        }

        if ((global as any).activeSessions) {
          (global as any).activeSessions.set(conversationId, {
            sessionId,
            conversationId,
            projectPath: actualProjectPath || "",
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
        log(`Failed to create conversation, queueing for retry: ${errMsg}`);

        await retainPendingTranscript(
          pendingMessages,
          sessionId,
          messages,
          filePath,
          lastPosition + bytesConsumed,
        );

        // A subagent whose create failed must stay re-parentable no matter what
        // the retry ends up sending (e.g. a stale persisted op from an older
        // daemon): the pending-link sweep re-links it once both sides are cached.
        // jx70pyh (2026-07-29): a network blip here minted a workflow agent as a
        // flat, unparented conversation because the retry op dropped the parent.
        const subagentParentSession = subagentParent;
        if (subagentParentSession) {
          pendingSubagentParents.set(sessionId, subagentParentSession);
        }

        if (createAttempt.params) {
          // Retry exactly what the direct call attempted — rebuilding a reduced
          // param set here silently dropped parentConversationId/isSubagent.
          transcriptWriter.queueConversation(
            retryQueue,
            createAttempt.params as unknown as Record<string, unknown>,
            errMsg,
          );
          return;
        }

        // Create failed before the params were assembled — rebuild what we can.
        const slug = metadata.slug;
        const firstMsgTimestamp = messages[0]?.timestamp;
        const retryDirName = path.basename(path.dirname(filePath));
        const retryDecoded = retryDirName
          ? passHost().decodeProjectDirName(retryDirName)
          : undefined;
        const retryProjectPath = pickProjectPath({
          decodedSlugPath: retryDecoded || projectPath,
          recordedCwd: metadata.cwd,
          home: process.env.HOME,
        });
        const gitInfo = await passHost().transcriptGitInfo(
          retryProjectPath,
          sessionId,
        );

        transcriptWriter.queueConversation(
          retryQueue,
          {
            userId,
            teamId,
            sessionId,
            agentType: overrideAgentType || "claude_code",
            projectPath: retryProjectPath,
            slug,
            startedAt: firstMsgTimestamp,
            gitInfo,
            isSubagent: subagentTranscript || undefined,
          },
          errMsg,
        );

        return;
      }
    }

    // Spawned-child link that failed at creation (child process not visible
    // yet) — bounded retries on later passes, no-op once resolved or exhausted.
    if (conversationId && spawnLinkAttempts.has(sessionId)) {
      maybeRetrySpawnLink(
        filePath,
        sessionId,
        "claude",
        conversationId,
        syncService,
        conversationCache,
      ).catch(() => {});
    }

    // A session recorded before the daemon marked interactive launches gains the mark its head shows (interactiveMark.ts).
    if (conversationId)
      void import("./interactiveMark.js").then(({ healInteractiveMark }) =>
        healInteractiveMark(
          (id) => syncService.markInteractive(id),
          conversationId,
          metadata.cliFlags,
          log,
        ),
      );

    // Agent-team teammate? Link it to its lead (once, bounded attempts inside).
    // This runs on every pass, not only the create pass: a create that fell to
    // the retry queue (jx7akcgc, 2026-09-02: OCC conflict on sync_heads) has no
    // conversation yet on the pass that saw the stamp, and the lead may only
    // resolve once the team's panes are live. Cheap string gate first — only
    // teammate transcripts carry the stamp.
    if (
      conversationId &&
      !subagentTranscript &&
      !teamLinkDone.has(sessionId) &&
      metadata.teamInfo
    ) {
      maybeLinkTeamSpawn(
        sessionId,
        conversationId,
        JSON.stringify(metadata.teamInfo),
        syncService,
        conversationCache,
      ).catch((err) => {
        log(
          `Teammate link attempt failed for ${sessionId.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }

    // Intercept plan mode tool calls (ExitPlanMode, TaskCreate, TaskUpdate) and sync to Convex
    if (
      conversationId &&
      metadata.planTools?.length &&
      !(await syncClaudePlanTools({
        filePath,
        sessionId,
        conversationId,
        conversationCache,
        syncService,
        metadata,
        ingest,
      }))
    )
      return;

    await trackTmuxSpawns(
      messages,
      conversationId,
      syncService,
      conversationCache,
    );

    passHost().syncSkillsForConversation(
      conversationId,
      projectPath,
      syncService,
    );

    // A delivered user turn (typed, injected, or a harness wake) starts a turn
    // and spends any declared settle verdict from before it — the transcript is
    // the authority, not sync success, so this precedes the batch send. Subagent
    // transcripts sync under their own session id, so a workflow's internal
    // turns never move the parent session's mark.
    if (!subagentTranscript) {
      const turnTs = passHost().latestTurnStartTs(messages);
      if (turnTs !== null) passHost().markTurnStarted(sessionId, turnTs);
    }

    const batchResult = await transcriptWriter.syncMessages(
      messages,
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
      const recreated = await recreateClaudeTranscriptConversation({
        filePath,
        sessionId,
        projectPath,
        conversationId,
        syncService,
        userId,
        teamId,
        conversationCache,
        retryQueue,
        pendingMessages,
        metadata,
        messages,
        parentConversationId,
        subagentParent,
        subagentTranscript,
        overrideAgentType,
      });
      if (!recreated) return;
      conversationId = recreated;
    }

    await commitTranscriptIngest(
      ingest,
      sessionId,
      conversationId,
      conversationCache,
      () => {
        setPosition(filePath, lastPosition + bytesConsumed);
        if (metadata.backupAttempted) bakImageRecoveryDone.add(filePath);
        permissionJustResolved.consume(sessionId, permissionObservation);
        markSynced(
          filePath,
          lastPosition + bytesConsumed,
          messages.length,
          conversationId,
        );
      },
    );
    if (isSubagent)
      void subagentFinish.noteGrowth(filePath, conversationId, syncService);
    log(
      `Synced ${messages.length} messages for session ${sessionId} [SYNC-TIMING] pass_started=${new Date(passStartedAt).toISOString()} pass=${Date.now() - passStartedAt}ms`,
    );
    syncStats.messagesSynced += messages.length;
    syncStats.sessionsActive.add(sessionId);
    // A subagent has no process of its own to register (isSubagentTranscriptPath).
    if (!subagentTranscript)
      passHost().tryRegisterSessionProcess(sessionId, "claude");

    noteClaudeTurnStatus({
      filePath,
      sessionId,
      conversationId,
      syncService,
      metadata,
      messages,
      size: stats.size,
    });

    updateStateCallback();

    await continueSyncPass(
      lastPosition,
      bytesConsumed,
      stats.size,
      continuationDepth,
      () =>
        processSessionFilePass(
          filePath,
          sessionId,
          projectPath,
          syncService,
          userId,
          teamId,
          conversationCache,
          retryQueue,
          pendingMessages,
          titleCache,
          updateStateCallback,
          parentConversationId,
          overrideAgentType,
          continuationDepth + 1,
        ),
    );
  } catch (err: any) {
    if (err.code === "EACCES" || err.code === "EPERM") {
      log(
        `Warning: Permission denied reading ${filePath}. Will retry when permissions are restored.`,
      );
      transcriptRetryOwners.defer(path.resolve(filePath), sessionId);
      return;
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    const stack = err instanceof Error && err.stack ? `\n${err.stack}` : "";
    logTranscriptFailure(
      `processSessionFile failed for ${sessionId.slice(0, 8)} at position=${lastPosition}`,
      `${errMsg}${stack}`,
    );
    noteTranscriptFailure(sessionId, errMsg);
    throw err;
  }
}

const sessionBindingAsserted = new Set<string>();

const planHandoffChecked = new Set<string>();

import * as path from "path";
import {
  type SyncService,
  type CreateConversationParams,
  AuthExpiredError,
} from "./syncService.js";
import type { ConversationCache } from "./daemon-commands/dependencies.js";
import type { IngestResult } from "./workers/ingestTypes.js";
import {
  subagentDescriptions,
  planHandoffChildren,
  syncStats,
  planModeSynced,
  planModePlanMap,
  pendingSubagentParents,
  planModeTaskMap,
  type PendingMessages,
  pendingInteractivePrompts,
  idleTimers,
  lastHookStatus,
} from "./transcript-pass-state.js";
import {
  resolveSpawnerConversation,
  spawnLinkAttempts,
} from "./spawn-links.js";
import { log, logConvexFailure } from "./daemon-log.js";
import { triggerRunTaskId, forgetTriggerRun } from "./taskScheduler.js";
import { headlessRunStaysOutOfInbox } from "./headlessRuns.js";
import {
  captureTranscriptMapping,
  assertTranscriptAuthority,
  transcriptRetryOwners,
  TranscriptIngestRetry,
  transcriptWriter,
  transcriptRetries,
} from "./transcript-pass-support.js";
import {
  subagentFinish,
  resolvePendingSubagentLinks,
} from "./subagent-links.js";
import { linkPlanHandoffChild } from "./planHandoff.js";
import { pickProjectPath } from "./projectPathResolver.js";
import {
  validateTranscriptIngest,
  ingestMessageTitle,
} from "./workers/ingest-client.js";
import type { RetryQueue } from "@codecast/transcript-ingest/retry-queue";
import {
  isInterruptControlMessage,
  resolveTurnEndStatus,
} from "./transcript-turn-status.js";
import { passHost } from "./transcript-pass-host.js";

const IDLE_DEBOUNCE_MS = 5_000;

const lastIdleNotifiedSize = new Map<string, number>();

export async function createClaudeTranscriptConversation(
  input: {
    filePath: string;
    sessionId: string;
    syncService: SyncService;
    userId: string;
    teamId: string | undefined;
    conversationCache: ConversationCache;
    metadata: IngestResult["metadata"];
    subagentTranscript: boolean;
    subagentParent: string | undefined;
    isSubagent: boolean;
    isPlanHandoff: boolean;
    parentConversationId: string | undefined;
    parentMessageUuid: string | undefined;
    overrideAgentType: "claude_code" | undefined;
    actualProjectPath: string;
    slug: string | undefined;
    title: string | undefined;
    firstMessageTimestamp: CreateConversationParams["startedAt"];
    gitInfo: CreateConversationParams["gitInfo"];
  },
  onParams: (params: CreateConversationParams) => void,
): Promise<{
  conversationId: string;
  parentConversationId: string | undefined;
}> {
  const {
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
    parentMessageUuid,
    overrideAgentType,
    actualProjectPath,
    slug,
    title,
    firstMessageTimestamp,
    gitInfo,
  } = input;
  let parentConversationId = input.parentConversationId;
  const cliFlags = metadata.cliFlags;
  let subagentDescription: string | undefined;
  let subagentAgentType: string | undefined;
  if (subagentTranscript && metadata.subagent) {
    subagentDescription = metadata.subagent.description;
    subagentAgentType = metadata.subagent.agentType;
    if (subagentDescription)
      subagentDescriptions.set(sessionId, subagentDescription);
  }
  // Teammate transcripts self-identify on every line — stamp the team
  // identity at create so the row never exists without it. The parent
  // LINK still happens via maybeLinkTeamSpawn below (lead resolution).
  const teamInfo = !subagentTranscript ? metadata.teamInfo : undefined;
  // A headless claude child (`claude -p` run from another session's Bash)
  // nests under its spawner as a subagent. Fork lineage (parentMessageUuid)
  // and agent-team teammates keep their first-class semantics — teammates
  // link via linkSpawnedBy, never via parent_conversation_id.
  if (
    !parentConversationId &&
    !subagentTranscript &&
    !parentMessageUuid &&
    !teamInfo
  ) {
    try {
      const spawnerConvId = await resolveSpawnerConversation(
        filePath,
        sessionId,
        "claude",
        conversationCache,
      );
      if (spawnerConvId) {
        parentConversationId = spawnerConvId;
        log(
          `Detected spawned claude session ${sessionId.slice(0, 8)} -> parent ${spawnerConvId.slice(0, 12)} via process ancestry`,
        );
      }
    } catch {}
    if (!parentConversationId) spawnLinkAttempts.set(sessionId, 1);
  }
  const agentTaskId = triggerRunTaskId(sessionId);
  const createParams: CreateConversationParams = {
    userId,
    teamId,
    sessionId,
    agentType: overrideAgentType || "claude_code",
    projectPath: actualProjectPath,
    slug,
    title,
    startedAt: firstMessageTimestamp,
    parentMessageUuid: isPlanHandoff
      ? "plan-handoff"
      : parentConversationId
        ? undefined
        : parentMessageUuid,
    parentConversationId,
    gitInfo,
    cliFlags: cliFlags || undefined,
    subagentDescription,
    // Path-derived: true even when the parent conversation isn't cached
    // yet, so the server never briefly sees this as a top-level session.
    // A headless run (`claude -p`) whose spawner nobody could name is
    // still no inbox card (headlessRuns.ts); a later pass can link it.
    isSubagent:
      subagentTranscript ||
      headlessRunStaysOutOfInbox({
        headless: !!cliFlags?.includes("--print"),
        triggerRun: !!agentTaskId,
        forkOrHandoff: !!parentMessageUuid || isPlanHandoff,
        teammate: !!teamInfo,
      }) ||
      undefined,
    agentTaskId,
    agentTeamName: teamInfo?.teamName,
    agentName: teamInfo?.agentName,
  };
  const finishCreate = captureTranscriptMapping(sessionId, conversationCache);
  onParams(createParams);
  let conversationId = await syncService.createConversation(createParams);
  conversationId = finishCreate(conversationId);
  if (createParams.agentTaskId) forgetTriggerRun(sessionId);
  if (isSubagent) subagentFinish.noteCreated(filePath);
  conversationCache[sessionId] = conversationId;
  passHost().saveConversationCache(conversationCache);
  if (isPlanHandoff && parentConversationId) {
    linkPlanHandoffChild(
      planHandoffChildren,
      parentConversationId,
      conversationId,
    );
    log(
      `Registered plan handoff: parent ${parentConversationId.slice(0, 12)} -> child ${conversationId.slice(0, 12)}`,
    );
  }
  log(`Created conversation ${conversationId} for session ${sessionId}`);
  syncStats.conversationsCreated++;
  passHost().syncSkillsForConversation(
    conversationId,
    actualProjectPath,
    syncService,
  );

  // Create plan entity for Plan-type subagents and bind to parent conversation
  if (
    subagentAgentType === "Plan" &&
    parentConversationId &&
    !planModeSynced.has(sessionId)
  ) {
    planModeSynced.add(sessionId);
    const parentSessionUuid = subagentParent;
    if (parentSessionUuid) {
      syncService
        .syncPlanFromPlanMode({
          sessionId: parentSessionUuid,
          planContent: `# ${subagentDescription || "Plan"}`,
          projectPath: actualProjectPath,
        })
        .then((planShortId) => {
          if (planShortId) {
            planModePlanMap.set(sessionId, planShortId);
            passHost().savePlanModeCache();
            log(
              `Created plan ${planShortId} for Plan subagent ${sessionId.slice(0, 8)}, bound to parent ${parentSessionUuid.slice(0, 8)}`,
            );
          }
        })
        .catch((err) => {
          log(
            `Failed to create plan for Plan subagent: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    }
  }

  // Detect tmux and register managed session
  passHost()
    .findSessionProcess(sessionId, "claude")
    .then((proc) => {
      if (!proc) return;
      passHost()
        .findTmuxPaneForTty(proc.tty)
        .then((tmuxPane) => {
          const tmuxSessionName = tmuxPane?.split(":")[0];
          syncService
            .registerManagedSession(
              sessionId,
              proc.pid,
              tmuxSessionName,
              conversationId,
            )
            .catch(logConvexFailure);
          if (tmuxSessionName)
            log(
              `Registered managed session for ${sessionId.slice(0, 8)} (tmux: ${tmuxSessionName})`,
            );
        })
        .catch(() => {
          syncService
            .registerManagedSession(
              sessionId,
              process.pid,
              undefined,
              conversationId,
            )
            .catch(logConvexFailure);
        });
    })
    .catch(() => {
      syncService
        .registerManagedSession(
          sessionId,
          process.pid,
          undefined,
          conversationId,
        )
        .catch(logConvexFailure);
    });

  // Resolve pending subagent links now that this session is cached —
  // both when it is the parent of queued children AND when it is itself a
  // queued child whose parent appeared during our in-flight create.
  for (const link of resolvePendingSubagentLinks(
    sessionId,
    conversationId,
    pendingSubagentParents,
    conversationCache,
  )) {
    syncService
      .linkSessions(
        link.parentConvId,
        link.childConvId,
        subagentDescriptions.get(link.childSessionId),
      )
      .then(() => {
        log(
          `Linked pending subagent ${link.childSessionId.slice(0, 8)} -> parent ${link.parentSessionId.slice(0, 8)}`,
        );
      })
      .catch((err) => {
        log(
          `Failed to link subagent ${link.childSessionId.slice(0, 8)}: ${err}`,
        );
      });
    pendingSubagentParents.delete(link.childSessionId);
  }
  return { conversationId, parentConversationId };
}

export async function syncClaudePlanTools(input: {
  filePath: string;
  sessionId: string;
  conversationId: string;
  conversationCache: ConversationCache;
  syncService: SyncService;
  metadata: IngestResult["metadata"];
  ingest: IngestResult;
}): Promise<boolean> {
  const {
    filePath,
    sessionId,
    conversationId,
    conversationCache,
    syncService,
    metadata,
    ingest,
  } = input;
  if (!metadata.planTools) return true;
  for (const block of metadata.planTools) {
    if (
      block.name === "ExitPlanMode" &&
      block.input?.plan &&
      !planModeSynced.has(sessionId)
    ) {
      planModeSynced.add(sessionId);
      const dirName = path.basename(path.dirname(filePath));
      const projPath = dirName
        ? pickProjectPath({
            decodedSlugPath: passHost().decodeProjectDirName(dirName),
            recordedCwd: metadata.cwd,
            home: process.env.HOME,
          })
        : undefined;
      try {
        const planShortId = await syncService.syncPlanFromPlanMode({
          sessionId,
          planContent: block.input.plan,
          projectPath: projPath,
        });
        if (planShortId) {
          planModePlanMap.set(sessionId, planShortId);
          passHost().savePlanModeCache();
        }
        log(
          `Synced plan_mode plan ${planShortId} for session ${sessionId.slice(0, 8)} (${block.input.plan.length} chars)`,
        );
      } catch (err) {
        log(
          `Failed to sync plan_mode: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (block.name === "TaskCreate" && block.input?.subject) {
      const receiptKey = `occurrence:${block.occurrence}`;
      let taskMap = planModeTaskMap.get(sessionId);
      if (!taskMap?.has(receiptKey)) {
        assertTranscriptAuthority(sessionId, conversationId, conversationCache);
        let shortId: string | null;
        try {
          shortId = await syncService.syncTaskFromPlanMode({
            sessionId,
            title: block.input.subject,
            description: block.input.description,
            planShortId: planModePlanMap.get(sessionId),
            clientKey: `transcript-task:${block.occurrence}`,
          });
        } catch (err) {
          if (err instanceof AuthExpiredError) {
            transcriptRetryOwners.defer(path.resolve(filePath), sessionId);
            return false;
          }
          log(
            `Failed to sync TaskCreate: ${err instanceof Error ? err.message : String(err)}`,
          );
          throw new TranscriptIngestRetry(
            `Transcript ${sessionId} retains unresolved TaskCreate ${block.occurrence}`,
          );
        }
        if (!shortId)
          throw new TranscriptIngestRetry(
            `Transcript ${sessionId} retains unresolved TaskCreate ${block.occurrence}`,
          );
        await validateTranscriptIngest(ingest);
        assertTranscriptAuthority(sessionId, conversationId, conversationCache);
        taskMap = planModeTaskMap.get(sessionId) ?? new Map<string, string>();
        if (!taskMap.has(receiptKey)) {
          let localId = 1;
          for (const key of taskMap.keys())
            if (/^[1-9][0-9]*$/.test(key))
              localId = Math.max(localId, Number(key) + 1);
          taskMap.set(String(localId), shortId);
          taskMap.set(receiptKey, shortId);
          planModeTaskMap.set(sessionId, taskMap);
          passHost().savePlanModeCache();
          log(
            `Synced task ${shortId} from TaskCreate in session ${sessionId.slice(0, 8)}: ${block.input.subject}`,
          );
        }
      }
    }

    if (
      block.name === "TaskUpdate" &&
      block.input?.taskId &&
      block.input?.status
    ) {
      const taskMap = planModeTaskMap.get(sessionId);
      const shortId = taskMap?.get(String(block.input.taskId));
      if (shortId) {
        const rawStatus = String(block.input.status);
        const statusMap: Record<string, string> = {
          pending: "open",
          open: "open",
          backlog: "backlog",
          in_progress: "in_progress",
          in_review: "in_review",
          completed: "done",
          done: "done",
          deleted: "dropped",
          cancelled: "dropped",
          dropped: "dropped",
        };
        const status = statusMap[rawStatus];
        if (!status) {
          log(
            `Skipping TaskUpdate sync for ${shortId}: unknown status "${rawStatus}"`,
          );
        } else {
          try {
            await syncService.updateTaskStatus(shortId, status, sessionId);
            log(
              `Updated task ${shortId} -> ${status} in session ${sessionId.slice(0, 8)}`,
            );
          } catch (err) {
            log(
              `Failed to sync TaskUpdate: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }
    }
  }
  return true;
}

export async function recreateClaudeTranscriptConversation(input: {
  filePath: string;
  sessionId: string;
  projectPath: string;
  conversationId: string;
  syncService: SyncService;
  userId: string;
  teamId: string | undefined;
  conversationCache: ConversationCache;
  retryQueue: RetryQueue;
  pendingMessages: PendingMessages;
  metadata: IngestResult["metadata"];
  messages: IngestResult["messages"];
  parentConversationId: string | undefined;
  subagentParent: string | undefined;
  subagentTranscript: boolean;
  overrideAgentType: "claude_code" | undefined;
}): Promise<string | null> {
  const {
    filePath,
    sessionId,
    projectPath,
    conversationId: staleConversationId,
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
  } = input;
  if (conversationCache[sessionId] !== staleConversationId) return null;
  log(
    `Conversation ${staleConversationId} not found, invalidating cache and recreating...`,
  );
  delete conversationCache[sessionId];
  passHost().saveConversationCache(conversationCache);

  const slug = metadata.slug;
  const firstMessageTimestamp = messages[0]?.timestamp;
  const recreateDirName = path.basename(path.dirname(filePath));
  const recreateDecoded = recreateDirName
    ? passHost().decodeProjectDirName(recreateDirName)
    : undefined;
  const recreateProjectPath = pickProjectPath({
    decodedSlugPath: recreateDecoded || projectPath,
    recordedCwd: metadata.cwd,
    home: process.env.HOME,
  });
  const gitInfo = await passHost().transcriptGitInfo(
    recreateProjectPath,
    sessionId,
  );

  try {
    const firstUserMessage = messages.find((msg) => msg.role === "user");
    const title = firstUserMessage
      ? ingestMessageTitle(firstUserMessage)
      : undefined;

    // A recreated subagent keeps its place under its parent, exactly as the
    // first create placed it; without these it comes back as a top-level
    // inbox session.
    const recreateParent =
      parentConversationId ??
      (subagentParent ? conversationCache[subagentParent] : undefined);
    const finishCreate = captureTranscriptMapping(sessionId, conversationCache);
    let conversationId = await syncService.createConversation({
      userId,
      teamId,
      sessionId,
      agentType: overrideAgentType || "claude_code",
      projectPath: recreateProjectPath,
      slug,
      title,
      startedAt: firstMessageTimestamp,
      gitInfo,
      parentConversationId: recreateParent,
      isSubagent: subagentTranscript || undefined,
    });
    conversationId = finishCreate(conversationId);
    conversationCache[sessionId] = conversationId;
    passHost().saveConversationCache(conversationCache);
    log(`Recreated conversation ${conversationId} for session ${sessionId}`);

    const retryResult = await transcriptWriter.syncMessages(
      messages,
      conversationId,
      syncService,
      retryQueue,
      pendingMessages,
      sessionId,
      conversationCache,
      [sessionId],
    );
    if (!retryResult.accepted) return null;
    return conversationId;
  } catch (retryErr) {
    const retryErrMsg =
      retryErr instanceof Error ? retryErr.message : String(retryErr);
    transcriptRetries.add(sessionId);
    log(`Failed to recreate conversation and add messages: ${retryErrMsg}`);
    return null;
  }
}

export function noteClaudeTurnStatus(input: {
  filePath: string;
  sessionId: string;
  conversationId: string | undefined;
  syncService: SyncService;
  metadata: IngestResult["metadata"];
  messages: IngestResult["messages"];
  size: number;
}): void {
  const {
    filePath,
    sessionId,
    conversationId,
    syncService,
    metadata,
    messages,
    size,
  } = input;
  const askTc = messages
    .flatMap((m) => m.toolCalls || [])
    .find((tc: any) => tc.name === "AskUserQuestion");
  if (askTc && !pendingInteractivePrompts.has(sessionId)) {
    const inp = askTc.input as any;
    const options = inp?.questions?.[0]?.options || [];
    pendingInteractivePrompts.set(sessionId, {
      timestamp: Date.now(),
      options,
    });
    log(
      `AskUserQuestion in JSONL for ${sessionId.slice(0, 8)}, set pending prompt guard`,
    );
    if (conversationId) {
      passHost().sendAgentStatus(
        syncService,
        conversationId,
        sessionId,
        "permission_blocked",
      );
    }
  }

  const lastMessage = messages[messages.length - 1];
  const wasInterrupted =
    lastMessage?.role === "user" &&
    isInterruptControlMessage(lastMessage.content);

  const lastAssistantMessage = messages
    .filter((m) => m.role === "assistant")
    .pop();
  if (lastAssistantMessage && conversationId) {
    const permissionPrompt = metadata.permissionPrompt;
    if (!permissionPrompt) {
      const existingTimer = idleTimers.get(sessionId);
      if (existingTimer) clearTimeout(existingTimer);

      if (wasInterrupted) {
        idleTimers.delete(sessionId);
        lastIdleNotifiedSize.set(sessionId, size);
        passHost().sendAgentStatus(
          syncService,
          conversationId,
          sessionId,
          "idle",
        );
      } else if (lastHookStatus.has(sessionId)) {
        // Single-writer rule: when the status hook is active for a session,
        // its handler is the only emitter of agent_status. The transcript
        // watcher used to second-guess it via a 30s recency cliff plus a
        // size-debounced fallback, which produced working/idle flap whenever
        // the model paused mid-turn between tool calls.
        idleTimers.delete(sessionId);
      } else {
        // No hook history — fall back to transcript heuristics. This path is
        // for sessions where the codecast status hook isn't installed.
        const hasPendingToolCalls =
          (lastAssistantMessage.toolCalls?.length ?? 0) > 0 &&
          !messages.some(
            (m) =>
              m.role === "assistant" &&
              (m.toolResults?.length ?? 0) > 0 &&
              m.timestamp >= lastAssistantMessage.timestamp,
          );

        if (hasPendingToolCalls) {
          passHost().sendAgentStatus(
            syncService,
            conversationId,
            sessionId,
            "working",
          );
          idleTimers.delete(sessionId);
        } else if (lastAssistantMessage.stopReason === "end_turn") {
          idleTimers.delete(sessionId);
          const capturedSize = size;
          if (capturedSize !== lastIdleNotifiedSize.get(sessionId)) {
            lastIdleNotifiedSize.set(sessionId, capturedSize);
            passHost().sendAgentStatus(
              syncService,
              conversationId,
              sessionId,
              resolveTurnEndStatus(sessionId, {
                path: filePath,
                agentType: "claude",
              }),
            );
          }
        } else {
          passHost().sendAgentStatus(
            syncService,
            conversationId,
            sessionId,
            "working",
          );
          const capturedSize = size;
          const capturedConvId = conversationId;

          if (capturedSize !== lastIdleNotifiedSize.get(sessionId)) {
            lastIdleNotifiedSize.set(sessionId, capturedSize);
            idleTimers.set(
              sessionId,
              setTimeout(() => {
                idleTimers.delete(sessionId);
                passHost().sendAgentStatus(
                  syncService,
                  capturedConvId,
                  sessionId,
                  resolveTurnEndStatus(sessionId, {
                    path: filePath,
                    agentType: "claude",
                  }),
                );
              }, IDLE_DEBOUNCE_MS),
            );
          }
        }
      }
    }
  } else if (conversationId) {
    const existingTimer = idleTimers.get(sessionId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      idleTimers.delete(sessionId);
    }
    if (wasInterrupted) {
      // Interruption message arrived without an assistant message in this batch
      // (assistant messages were already synced earlier). Transition to idle immediately.
      log(
        `Interrupted session detected (no assistant msg in batch): ${sessionId.slice(0, 8)}, setting idle`,
      );
      lastIdleNotifiedSize.set(sessionId, size);
      passHost().sendAgentStatus(
        syncService,
        conversationId,
        sessionId,
        "idle",
      );
    } else {
      lastIdleNotifiedSize.delete(sessionId);
    }
  }
}

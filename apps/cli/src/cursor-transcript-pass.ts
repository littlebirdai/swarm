import * as path from "path";
import {
  runTranscriptPass,
  transcriptCountReplaced,
  transcriptRetryOwners,
  TRANSCRIPT_PENDING_ROWS,
  captureTranscriptMapping,
  flushPendingTranscript,
  retainPendingTranscript,
  transcriptWriter,
  transcriptRetries,
  commitTranscriptIngest,
  ingestStat,
  assertTranscriptReadGeneration,
  continueSyncPass,
  refuseTranscript,
} from "./transcript-pass-support.js";
import { type SyncService, AuthExpiredError } from "./syncService.js";
import type { ConversationCache } from "./daemon-commands/dependencies.js";
import type { RetryQueue } from "@codecast/transcript-ingest/retry-queue";
import { type PendingMessages, syncStats } from "./transcript-pass-state.js";
import { getPosition, setPosition } from "./positionTracker.js";
import type { ParsedMessage } from "./parser.js";
import {
  readTranscriptIngest,
  ingestMessageTitle,
} from "./workers/ingest-client.js";
import { log, logTranscriptFailure } from "./daemon-log.js";
import { processTranscriptDeltaSession } from "./delta-transcript-pass.js";
import { isSessionRefusal } from "./session-refusal.js";
import { markSynced } from "./syncLedger.js";
import { passHost } from "./transcript-pass-host.js";

export async function processCursorSession(
  ...args: Parameters<typeof processCursorSessionPass>
): Promise<void> {
  return runTranscriptPass(args[1], path.resolve(args[0]), () =>
    processCursorSessionPass(...args),
  );
}

async function processCursorSessionPass(
  dbPath: string,
  sessionId: string,
  workspacePath: string,
  syncService: SyncService,
  userId: string,
  teamId: string | undefined,
  conversationCache: ConversationCache,
  retryQueue: RetryQueue,
  pendingMessages: PendingMessages,
  updateStateCallback: () => void,
): Promise<void> {
  let syncedCount = getPosition(dbPath);

  let result: {
    messages: ParsedMessage[];
    maxRowId: number;
    totalCount: number;
  };
  try {
    result = await readTranscriptIngest({
      client: "cursorDb",
      file: dbPath,
      sessionId,
      offset: syncedCount,
    });
    if (transcriptCountReplaced(result, syncedCount)) {
      syncedCount = 0;
      setPosition(dbPath, 0);
      result = await readTranscriptIngest({
        client: "cursorDb",
        file: dbPath,
        sessionId,
        offset: 0,
      });
    }
  } catch (err: any) {
    if (err.code === "EACCES" || err.code === "EPERM") {
      log(
        `Warning: Permission denied reading ${dbPath}. Will retry when permissions are restored.`,
      );
      transcriptRetryOwners.defer(path.resolve(dbPath), sessionId);
      return;
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    log(`Failed to extract messages from Cursor DB: ${errMsg}`);
    throw err;
  }

  const { totalCount } = result;
  const messages = result.messages.slice(0, TRANSCRIPT_PENDING_ROWS);
  const committedCount = syncedCount + messages.length;

  if (messages.length === 0) {
    return;
  }

  let conversationId = conversationCache[sessionId];

  if (!conversationId) {
    try {
      const firstMessageTimestamp = messages[0]?.timestamp;
      const firstUserMessage = messages.find((msg) => msg.role === "user");
      const title = firstUserMessage
        ? ingestMessageTitle(firstUserMessage)
        : undefined;

      const finishCreate = captureTranscriptMapping(
        sessionId,
        conversationCache,
      );
      conversationId = await syncService.createConversation({
        userId,
        teamId,
        sessionId,
        agentType: "cursor",
        projectPath: workspacePath,
        title,
        startedAt: firstMessageTimestamp,
      });
      conversationId = finishCreate(conversationId);
      conversationCache[sessionId] = conversationId;
      passHost().saveConversationCache(conversationCache);
      log(
        `Created conversation ${conversationId} for Cursor session ${sessionId}`,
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
    } catch (err) {
      if (err instanceof AuthExpiredError) {
        if (passHost().handleAuthFailure()) {
          transcriptRetryOwners.defer(path.resolve(dbPath), sessionId);
          log("⚠️  Authentication expired - sync paused");
          return;
        }
        // Let it fall through to retry queue
      }

      const errMsg = err instanceof Error ? err.message : String(err);
      log(
        `Failed to create Cursor conversation, queueing for retry: ${errMsg}`,
      );

      await retainPendingTranscript(
        pendingMessages,
        sessionId,
        messages,
        dbPath,
        totalCount,
      );

      const firstMsgTimestamp = messages[0]?.timestamp;

      transcriptWriter.queueConversation(
        retryQueue,
        {
          userId,
          teamId,
          sessionId,
          agentType: "cursor",
          projectPath: workspacePath,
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

    const firstMessageTimestamp = messages[0]?.timestamp;
    const firstUserMessage = messages.find((msg) => msg.role === "user");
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
        agentType: "cursor",
        projectPath: workspacePath,
        title,
        startedAt: firstMessageTimestamp,
      });
      conversationId = finishCreate(conversationId);
      conversationCache[sessionId] = conversationId;
      passHost().saveConversationCache(conversationCache);
      log(
        `Recreated conversation ${conversationId} for Cursor session ${sessionId}`,
      );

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
      if (!retryResult.accepted) return;
    } catch (retryErr) {
      const retryErrMsg =
        retryErr instanceof Error ? retryErr.message : String(retryErr);
      transcriptRetries.add(sessionId);
      log(`Failed to recreate conversation and add messages: ${retryErrMsg}`);
      return;
    }
  }

  await commitTranscriptIngest(
    result,
    sessionId,
    conversationId,
    conversationCache,
    () => {
      setPosition(dbPath, committedCount);
    },
    [sessionId],
    undefined,
    messages,
  );
  if (committedCount < totalCount) transcriptRetries.add(sessionId);
  log(`Synced ${messages.length} Cursor messages for session ${sessionId}`);
  syncStats.messagesSynced += messages.length;
  syncStats.sessionsActive.add(sessionId);

  updateStateCallback();
}

// Cursor's `.jsonl` transcripts (2026 CLI and IDE) are rewritten whole on
// every save, so they sync by per-record diff like pi/grok; the older `.txt`
// ones are append-only and keep the byte-offset pass.
export async function processCursorTranscriptFile(
  ...args: Parameters<typeof processCursorTranscriptFilePass>
): Promise<void> {
  if (args[0].endsWith(".jsonl")) {
    const [
      filePath,
      sessionId,
      syncService,
      userId,
      teamId,
      conversationCache,
      retryQueue,
      pendingMessages,
      updateStateCallback,
    ] = args;
    return processTranscriptDeltaSession(
      "cursor",
      filePath,
      sessionId,
      syncService,
      userId,
      teamId,
      conversationCache,
      retryQueue,
      pendingMessages,
      updateStateCallback,
    );
  }
  return runTranscriptPass(args[1], path.resolve(args[0]), () =>
    processCursorTranscriptFilePass(...args),
  );
}

async function processCursorTranscriptFilePass(
  filePath: string,
  sessionId: string,
  syncService: SyncService,
  userId: string,
  teamId: string | undefined,
  conversationCache: ConversationCache,
  retryQueue: RetryQueue,
  pendingMessages: PendingMessages,
  updateStateCallback: () => void,
  continuationDepth: number = 0,
): Promise<void> {
  const stats = await ingestStat(
    filePath,
    getPosition(filePath),
    "cursor",
    sessionId,
  );
  if (!stats || stats.size <= stats.lastPosition) return;
  const lastPosition = stats.lastPosition;

  try {
    // Windowed like claude ingest; the boundary keeps a multi line message
    // whole across passes (see cursorPassBoundary).
    const ingest = await readTranscriptIngest({
      client: "cursor",
      file: filePath,
      sessionId,
      offset: lastPosition,
    });
    assertTranscriptReadGeneration(ingest, stats.identity);
    const { messages, bytesConsumed } = ingest;
    if (!bytesConsumed) return;

    let conversationId = conversationCache[sessionId];

    if (messages.length === 0) {
      await commitTranscriptIngest(
        ingest,
        sessionId,
        conversationId,
        conversationCache,
        () => {
          setPosition(filePath, lastPosition + bytesConsumed);
        },
      );
      await continueSyncPass(
        lastPosition,
        bytesConsumed,
        stats.size,
        continuationDepth,
        () =>
          processCursorTranscriptFilePass(
            filePath,
            sessionId,
            syncService,
            userId,
            teamId,
            conversationCache,
            retryQueue,
            pendingMessages,
            updateStateCallback,
            continuationDepth + 1,
          ),
      );
      return;
    }

    if (!conversationId) {
      let projectPath: string | undefined;
      try {
        projectPath =
          (await passHost().findWorkspacePathForCursorConversation(
            sessionId,
          )) || undefined;
      } catch {
        projectPath = undefined;
      }

      const firstMessageTimestamp = messages[0]?.timestamp;
      const firstUserMessage = messages.find((msg) => msg.role === "user");
      const title = firstUserMessage
        ? ingestMessageTitle(firstUserMessage)
        : undefined;
      const gitInfo = projectPath
        ? await passHost().getGitInfo(projectPath)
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
          agentType: "cursor",
          projectPath,
          slug: undefined,
          title,
          startedAt: firstMessageTimestamp,
          parentMessageUuid: undefined,
          gitInfo,
        });
        conversationId = finishCreate(conversationId);
        conversationCache[sessionId] = conversationId;
        passHost().saveConversationCache(conversationCache);
        log(
          `Created conversation ${conversationId} for Cursor transcript ${sessionId}`,
        );
        syncStats.conversationsCreated++;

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
          `Failed to create Cursor conversation, queueing for retry: ${errMsg}`,
        );

        await retainPendingTranscript(
          pendingMessages,
          sessionId,
          messages,
          filePath,
          lastPosition + bytesConsumed,
        );

        transcriptWriter.queueConversation(
          retryQueue,
          {
            userId,
            teamId,
            sessionId,
            agentType: "cursor",
            projectPath,
            title,
            startedAt: firstMessageTimestamp,
            gitInfo,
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

      try {
        const projectPath =
          (await passHost().findWorkspacePathForCursorConversation(
            sessionId,
          )) || undefined;
        const firstMessageTimestamp = messages[0]?.timestamp;
        const firstUserMessage = messages.find((m) => m.role === "user");
        const title = firstUserMessage
          ? ingestMessageTitle(firstUserMessage)
          : undefined;
        const gitInfo = projectPath
          ? await passHost().getGitInfo(projectPath)
          : undefined;

        const finishCreate = captureTranscriptMapping(
          sessionId,
          conversationCache,
        );
        conversationId = await syncService.createConversation({
          userId,
          teamId,
          sessionId,
          agentType: "cursor",
          projectPath,
          slug: undefined,
          title,
          startedAt: firstMessageTimestamp,
          parentMessageUuid: undefined,
          gitInfo,
        });
        conversationId = finishCreate(conversationId);
        conversationCache[sessionId] = conversationId;
        passHost().saveConversationCache(conversationCache);
        log(
          `Recreated conversation ${conversationId} for Cursor transcript ${sessionId}`,
        );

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
        if (!retryResult.accepted) return;
      } catch (retryErr) {
        const retryErrMsg =
          retryErr instanceof Error ? retryErr.message : String(retryErr);
        transcriptRetries.add(sessionId);
        log(
          `Failed to recreate Cursor conversation and add messages: ${retryErrMsg}`,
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
    );
    log(
      `Synced ${messages.length} Cursor transcript messages for session ${sessionId}`,
    );
    syncStats.messagesSynced += messages.length;
    syncStats.sessionsActive.add(sessionId);

    updateStateCallback();

    await continueSyncPass(
      lastPosition,
      bytesConsumed,
      stats.size,
      continuationDepth,
      () =>
        processCursorTranscriptFilePass(
          filePath,
          sessionId,
          syncService,
          userId,
          teamId,
          conversationCache,
          retryQueue,
          pendingMessages,
          updateStateCallback,
          continuationDepth + 1,
        ),
    );
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logTranscriptFailure(
      `Error processing Cursor transcript file ${filePath}`,
      errMsg,
    );
    throw err;
  }
}

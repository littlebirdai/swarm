import {
  appServerThreads,
  persistedAppServerThreads,
  syncStats,
  appServerConversations,
  type PersistedAppServerThreadRecord,
} from "./transcript-pass-state.js";
import { managedHeartbeatSessions } from "./resume-state.js";
import {
  type RawMessage,
  syncLiveMessages,
} from "./transcript-pass-support.js";
import type { ConversationCache } from "./daemon-commands/dependencies.js";
import * as fs from "fs";
import { type AppServerThreadEntry } from "./codexTurnRecovery.js";
import { isAppServerManagedCodexSessionHead } from "./codexWatcher.js";
import { CodexAppServer, type ThreadItem } from "./codex-app-server.js";
import { SyncService } from "./syncService.js";
import { type RetryQueue } from "@codecast/transcript-ingest/retry-queue";
import { logError } from "./daemon-log.js";
import { heartbeatHost, type HeartbeatHost } from "./heartbeat-host.js";

// Tmux-kill policy: the daemon only tears down a managed tmux session in
// response to an *unambiguous* death signal — the session is no longer listed
// by tmux at all (a `tmux has-session` failure). Passive indicators ("no agent
// process visible in the pane's process tree", "JSONL hasn't been written for
// N minutes", "CPU is near zero") are never enough to justify auto-killing
// a worker. Operators drive repair via the UI's Kill & restart action when
// they see a session looks wedged.

// Heartbeat responses are intentionally ignored. The old "dismissed + idle for
// 1h → kill" auto-reap was removed: dismissal is a UI state, not a worker
// lifecycle signal — a user can dismiss a card and still expect the agent
// running when they return. Workers live until the user explicitly kills them.
// (The batched heartbeat therefore returns only a count, not per-session state.)

// Codex tmux pane monitoring for permission prompts
export const codexPermissionPollers = new Map<string, NodeJS.Timeout>();

export const codexPermissionRunning = new Set<string>();

type AppServerTurnProgress = {
  threadId: string;
  model?: string;
  items: ThreadItem[];
  lastSyncedSignature?: string;
  syncChain?: Promise<void>;
};

export const appServerTurnProgress = new Map<string, AppServerTurnProgress>();

export const APP_SERVER_THREAD_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export const appServerRecoveryRetryAt = new Map<string, number>();

export const appServerRecoveringThreads = new Set<string>();

/** New threads and turns must use the login currently on disk. Codex keeps
 * the account identity it started with in memory, so a browser login for a
 * different account requires an orderly app-server restart. Wait for recovery
 * before sending to an existing thread in the replacement process. */
export async function readyCodexAppServer(
  conversationId?: string,
): Promise<CodexAppServer | null> {
  const server = heartbeatHost().codexAppServerInstance();
  if (!server || heartbeatHost().appServerShuttingDown()) return null;
  await server.restartIfAuthChanged();
  // Fresh threads can start while unrelated saved conversations recover. A
  // message for an existing saved thread needs its binding before turn/start.
  if (
    conversationId &&
    persistedAppServerThreads.has(conversationId) &&
    !appServerConversations.has(conversationId)
  ) {
    appServerRecoveryRetryAt.delete(conversationId);
    await heartbeatHost().codexRecoveryQueue()?.demand(conversationId);
  }
  return server.running && !heartbeatHost().appServerShuttingDown()
    ? server
    : null;
}

export function isSupersededAppServerSession(
  sessionId: string,
  conversationId = heartbeatHost().conversationCacheRef()?.[sessionId],
  live: ReadonlyMap<string, string> = appServerConversations,
  persisted: ReadonlyMap<
    string,
    PersistedAppServerThreadRecord
  > = persistedAppServerThreads,
  cache:
    | Record<string, string>
    | null
    | undefined = heartbeatHost().conversationCacheRef(),
  reverse?: Readonly<Record<string, string>>,
): boolean {
  if (!conversationId) return false;
  const threadId =
    live.get(conversationId) ?? persisted.get(conversationId)?.threadId;
  if (threadId) return threadId !== sessionId;
  // After a switch away from Codex the live/persisted maps are empty, but the
  // conversation cache still aliases the old thread. A different live binding
  // means this id is leftover — its output must not land on the new agent.
  if (!cache) return false;
  const liveId = reverse
    ? reverse[conversationId]
    : heartbeatHost().findCachedSessionIdForConversation(cache, conversationId);
  return !!liveId && liveId !== sessionId;
}

// The superseded check for a fleet pass: `reverse` is the conversation cache
// inverted once for the whole pass. Without it every call scans the cache
// (41k entries on a busy machine) for the one conversation, twice per
// due session per tick, which pinned the loop through a 50s freeze under load
// (2026-10-14).
export function isSupersededInPass(
  sessionId: string,
  reverse?: Readonly<Record<string, string>>,
): boolean {
  const cache = heartbeatHost().conversationCacheRef();
  return isSupersededAppServerSession(
    sessionId,
    cache?.[sessionId],
    appServerConversations,
    persistedAppServerThreads,
    cache,
    reverse,
  );
}

export function currentHeartbeatSessions(
  sessions: Iterable<string> = managedHeartbeatSessions,
  cache: ConversationCache | null = heartbeatHost().conversationCacheRef(),
  live: ReadonlyMap<string, string> = appServerConversations,
  persisted: ReadonlyMap<
    string,
    PersistedAppServerThreadRecord
  > = persistedAppServerThreads,
  reverse: Readonly<Record<string, string>> = cache
    ? heartbeatHost().buildReverseConversationCache(cache)
    : {},
  ownedPilot:
    | Pick<
        NonNullable<ReturnType<HeartbeatHost["codexOwnedPilot"]>>,
        "ownsThread"
      >
    | undefined = heartbeatHost().codexOwnedPilot(),
): string[] {
  return [...sessions].filter(
    (id) =>
      !ownedPilot?.ownsThread(id) &&
      !isSupersededAppServerSession(
        id,
        cache?.[id],
        live,
        persisted,
        cache,
        reverse,
      ),
  );
}

export function codexForkParentIdFromHead(
  headContent: string,
): string | undefined {
  const firstLine = headContent
    .split("\n")
    .find((line) => line.trim().length > 0);
  if (!firstLine) return undefined;
  try {
    const parsed = JSON.parse(firstLine) as {
      type?: string;
      payload?: { forked_from_id?: string };
    };
    return parsed.type === "session_meta" &&
      typeof parsed.payload?.forked_from_id === "string"
      ? parsed.payload.forked_from_id
      : undefined;
  } catch {
    return undefined;
  }
}

export function isAppServerOwnedCodexTranscript(
  sessionId: string,
  headContent: string,
  liveThreadIds: ReadonlySet<string>,
  persistedThreadIds: ReadonlySet<string>,
  pendingForkParents: ReadonlySet<string>,
): boolean {
  if (isAppServerManagedCodexSessionHead(headContent)) return true;
  if (liveThreadIds.has(sessionId) || persistedThreadIds.has(sessionId))
    return true;
  const forkParentId = codexForkParentIdFromHead(headContent);
  return !!forkParentId && pendingForkParents.has(forkParentId);
}

/** A rollout the app-server forked from a codecast import (a `codecast-fork-*`
 *  file written by generateCodexJsonl) starts with the whole imported history
 *  replayed under fresh item ids and fork-time timestamps. Nothing in that
 *  prefix is new: it is the conversation's own past, already in Convex. If the
 *  fork's registration never landed (thread/fork timed out, daemon restarted),
 *  ingesting the file from offset 0 re-creates every message as if typed at
 *  fork time (jx7652s and jx7b88a, 2026-09-04). So on the FIRST sight of such
 *  a rollout with no position, pin it at EOF; later appends are real turns
 *  (a tmux `codex resume` fallback writes there) and sync normally. */
export function isImportBornCodexRolloutFirstSight(
  lastPosition: number,
  forkParentFileName: string | null,
): boolean {
  return (
    lastPosition === 0 &&
    !!forkParentFileName &&
    forkParentFileName.startsWith("codecast-fork-")
  );
}

export function upsertAppServerThreadRegistration(
  threads: Map<string, AppServerThreadEntry>,
  conversations: Map<string, string>,
  conversationId: string,
  threadId: string,
  extra?: Partial<AppServerThreadEntry>,
): void {
  const existingThreadId = conversations.get(conversationId);
  if (existingThreadId && existingThreadId !== threadId) {
    const existingThreadEntry = threads.get(existingThreadId);
    if (existingThreadEntry?.conversationId === conversationId) {
      threads.delete(existingThreadId);
    }
  }

  const existingConversation = threads.get(threadId)?.conversationId;
  if (existingConversation && existingConversation !== conversationId) {
    conversations.delete(existingConversation);
  }

  threads.set(threadId, { threadId, conversationId, ...extra });
  conversations.set(conversationId, threadId);
}

export function removeAppServerThreadRegistration(
  threads: Map<string, AppServerThreadEntry>,
  conversations: Map<string, string>,
  conversationId: string,
  threadId?: string,
): void {
  const resolvedThreadId = threadId ?? conversations.get(conversationId);
  conversations.delete(conversationId);
  if (!resolvedThreadId) return;
  const existing = threads.get(resolvedThreadId);
  if (existing?.conversationId === conversationId) {
    threads.delete(resolvedThreadId);
  }
}

export function findActiveTurnForThread(threadId: string): string | undefined {
  for (const [turnId, progress] of appServerTurnProgress) {
    if (progress.threadId === threadId) return turnId;
  }
  return undefined;
}

export function makeAppServerTurnProgress(
  threadId: string,
  model?: string,
): AppServerTurnProgress {
  return {
    threadId,
    model,
    items: [],
  };
}

export function clearAppServerTurnProgress(turnId: string): void {
  appServerTurnProgress.delete(turnId);
}

export function clearLiveAppServerThreadRegistrations(): void {
  appServerThreads.clear();
  appServerConversations.clear();
  for (const turnId of appServerTurnProgress.keys()) {
    clearAppServerTurnProgress(turnId);
  }
}

function buildAppServerProgressSignature(messages: RawMessage[]): string {
  return JSON.stringify(
    messages.map((message) => ({
      uuid: message.uuid,
      role: message.role,
      content: message.content,
      thinking: message.thinking,
      toolCalls: message.toolCalls,
      toolResults: message.toolResults,
      images: message.images,
      files: message.files,
      subtype: message.subtype,
      model: message.model,
    })),
  );
}

export async function syncAppServerTurnMessagesIfChanged(
  turnId: string,
  conversationId: string,
  messages: RawMessage[],
  syncService: SyncService,
  retryQueue: RetryQueue,
  threadIdForLog: string,
): Promise<void> {
  if (messages.length === 0) return;
  const progress = appServerTurnProgress.get(turnId);
  if (!progress) return;
  const previous = progress.syncChain ?? Promise.resolve();
  messages = messages.map((message) =>
    message.role === "assistant" && !message.model
      ? { ...message, model: progress.model }
      : message,
  );
  const run = previous
    .catch(() => {})
    .then(async () => {
      const current = appServerTurnProgress.get(turnId);
      if (!current) return;
      const signature = buildAppServerProgressSignature(messages);
      if (current.lastSyncedSignature === signature) return;
      await syncLiveMessages(
        messages,
        conversationId,
        syncService,
        retryQueue,
        turnId,
        () => {
          current.lastSyncedSignature = signature;
          syncStats.messagesSynced += messages.length;
          syncStats.sessionsActive.add(threadIdForLog);
        },
      );
    });
  const marker = run.then(
    () => undefined,
    () => undefined,
  );
  progress.syncChain = marker;
  try {
    await run;
  } finally {
    if (progress.syncChain === marker) {
      progress.syncChain = undefined;
    }
  }
}

/** Returns false when the record could not be written, so a caller that needs
 *  the write to be durable (policy invalidation) can refuse to proceed. */
export function persistAppServerThreadRegistrations(): boolean {
  try {
    const data: Record<string, PersistedAppServerThreadRecord> = {};
    const now = Date.now();
    for (const [conversationId, record] of persistedAppServerThreads) {
      if (now - record.updatedAt < APP_SERVER_THREAD_TTL_MS) {
        data[conversationId] = record;
      }
    }
    const temp = `${heartbeatHost().APP_SERVER_THREADS_FILE()}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(data), "utf-8");
    fs.renameSync(temp, heartbeatHost().APP_SERVER_THREADS_FILE());
    return true;
  } catch (err) {
    logError(
      "[codex-app-server] could not persist thread registrations",
      err instanceof Error ? err : new Error(String(err)),
    );
    return false;
  }
}

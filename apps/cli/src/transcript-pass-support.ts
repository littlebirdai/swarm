import * as fs from "fs";
import * as path from "path";
import { TranscriptRetryOwner } from "./workers/ingestRetryOwner.js";
import { AuthExpiredError, type SyncService } from "./syncService.js";
import {
  codexModelPositions,
  bakImageRecoveryDone,
  type PendingMessages,
  geminiSyncedCounts,
  opencodeSyncedCounts,
  piSyncedSigs,
} from "./transcript-pass-state.js";
import { INGEST_WINDOW_ROWS } from "./workers/ingestTypes.js";
import { createTranscriptBatchWriter } from "@codecast/transcript-ingest/batch-writer";
import { log } from "./daemon-log.js";
import { checkTranscriptDeadline } from "./workers/ingestDeadline.js";
import {
  serializeTranscript,
  ingestRecord,
  ingestSource,
  samePersistedFile,
  transcriptSignatureWatermark,
  validateTranscriptIngest,
  ingestIdentity,
  sameIngestFile,
} from "./workers/ingest-client.js";
import { ingestRetainedWeight } from "./workers/ingestTransport.js";
import { mapSyncRole, mapMessageForSync } from "./workers/prepared-sync.js";
import { linkPendingSubagents } from "./subagent-links.js";
import type { ConversationCache } from "./daemon-commands/dependencies.js";
import { transcriptScopeRefusal } from "./syncScope.js";
import type { Config } from "./config/types.js";
import { managedExcludedPaths } from "./config/managedPolicy.js";
import { createHash } from "node:crypto";
import { getSyncRecord, updateSyncRecord } from "./syncLedger.js";
import { getPosition, setPosition } from "./positionTracker.js";
import { LiveTranscriptRetries } from "./live-transcript-retries.js";
import type { RetryQueue } from "@codecast/transcript-ingest/retry-queue";
import { passHost } from "./transcript-pass-host.js";

export class TranscriptIngestRetry extends Error {}

export const transcriptRetries = new Set<string>();

// Why each session's last transcript pass failed. A failing pass logs at info,
// which never leaves the machine, so the hourly health report names the
// reason beside each stuck file at warn, where it reaches the server.
export const transcriptLastFailure = new Map<
  string,
  { at: number; reason: string }
>();

export function noteTranscriptFailure(sessionId: string, reason: string): void {
  transcriptLastFailure.set(sessionId, {
    at: Date.now(),
    reason: reason.slice(0, 300),
  });
}

export const transcriptRetryOwners = new TranscriptRetryOwner({
  allowed: () =>
    !passHost().readDaemonState()?.authExpired && !passHost().isSyncPaused(),
  retryable: (error) => !(error instanceof AuthExpiredError),
  onMissing: async (source) => {
    codexModelPositions.delete(source.file);
    bakImageRecoveryDone.delete(source.file);
    await transcriptWriter.prune(source.file);
  },
});

export const TRANSCRIPT_PENDING_ROWS = INGEST_WINDOW_ROWS;

type PendingTranscriptRow = PendingMessages[string][number];

export const transcriptWriter = createTranscriptBatchWriter<
  RawMessage,
  PendingTranscriptRow,
  SyncService
>({
  pendingRows: TRANSCRIPT_PENDING_ROWS,
  log: (message, level) => log(message, level),
  checkDeadline: () => checkTranscriptDeadline(),
  serialize: (key, run) => serializeTranscript(key, run),
  ingestRecord: (message) => ingestRecord(message),
  retainedWeight: (message) =>
    ingestRetainedWeight(message, checkTranscriptDeadline),
  toPendingRow: (message, filePath, fileSize, record) => ({
    ...message,
    role: mapSyncRole(message.role),
    filePath,
    fileSize,
    ingestKey: record?.key,
    ingestSignature: record?.signature,
    ingestIdentity: record?.identity,
    ingestClient: record?.client,
  }),
  mapForSync: (message) => mapMessageForSync(message, false),
  stat: async (file) => {
    try {
      return await fs.promises.stat(file);
    } catch (err: any) {
      if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
      throw err;
    }
  },
  isAuthExpiredError: (error) => error instanceof AuthExpiredError,
  handleAuthFailure: () => passHost().handleAuthFailure(),
  resetAuthFailureCount: () => passHost().resetAuthFailureCount(),
  saveConversationCache: (cache) => passHost().saveConversationCache(cache),
  cachedSessionFor: (cache, conversationId) =>
    passHost().findCachedSessionIdForConversation(cache, conversationId),
  onConversationCreated: (sessionId, conversationId, cache, sync) =>
    linkPendingSubagents(sessionId, conversationId, cache, sync),
  markRetry: (sessionId) => transcriptRetries.add(sessionId),
  clearRetry: (sessionId) => transcriptRetries.delete(sessionId),
  noteFailure: (sessionId, reason) => noteTranscriptFailure(sessionId, reason),
  assertAuthority: (sessionId, conversationId, cache, keys) =>
    assertTranscriptAuthority(sessionId, conversationId, cache, keys),
  wake: (source) => transcriptRetryOwners.wake(source),
  defer: (file, sessionId) => transcriptRetryOwners.defer(file, sessionId),
});

export const retainPendingTranscript = transcriptWriter.retainPending;

export const flushPendingTranscript = transcriptWriter.flushPending;

export const retryCreateTranscriptConversation =
  transcriptWriter.retryCreateConversation;

export const executeRetryOperation = transcriptWriter.executeRetryOperation;

export async function runTranscriptPass(
  sessionId: string,
  file: string,
  run: () => Promise<void>,
): Promise<void> {
  return serializeTranscript(`ingest-session:${sessionId}`, () =>
    serializeTranscript(file, async () => {
      transcriptRetries.delete(sessionId);
      try {
        await transcriptWriter.prune(file);
        await run();
        if (transcriptRetries.has(sessionId))
          throw new TranscriptIngestRetry(
            `Transcript ${sessionId} retains unread data`,
          );
      } finally {
        transcriptRetries.delete(sessionId);
      }
    }),
  );
}

// A session the server refuses for good (isSessionRefusal) is consumed, not
// retained: retained rows kept the transcript stale, so every watchdog pass
// re-read it and queued another create that could never succeed (cd5e5287,
// moved as jx74yqy: 226 dropped creates in three days). New bytes try again, so
// a session pulled back to this account resumes syncing.
export async function refuseTranscript(
  result: { messages: RawMessage[] },
  pending: PendingMessages,
  sessionId: string,
  cache: ConversationCache,
  commit: () => void,
  error: string,
): Promise<void> {
  log(
    `Not syncing session ${sessionId} here, the server refuses it: ${error.split("\n").find((line) => line.includes("Session ")) ?? error}`,
    "warn",
  );
  transcriptWriter.publishPending(pending, sessionId, []);
  await commitTranscriptIngest(result, sessionId, undefined, cache, commit);
}

// Asked inside each pass so the watcher, the watchdog and a retry all agree. A
// refused pass commits nothing, so the transcript syncs in full once in scope.
export function transcriptOutOfScope(
  label: string,
  sessionId: string,
  workspacePath: string | null | undefined,
): boolean {
  const refusal = transcriptScopeRefusal(
    workspacePath ?? null,
    passHost().activeConfig() ?? {},
  );
  if (refusal) log(`Skipping ${label} session ${sessionId}: ${refusal}`);
  return refusal !== null;
}

/**
 * The folder a Gemini transcript belongs to, or null. gemini-cli keeps a
 * project's sessions in ~/.gemini/tmp/<project>/chats: it writes the folder to
 * a `.project_root` file beside `chats`, and older versions named <project> by
 * the SHA-256 of the folder instead. A hash names a folder only when it is one
 * the scope lists, selected or excluded.
 */
export function geminiWorkspace(
  transcriptPath: string,
  config: Config,
): string | null {
  const projectDir = path.dirname(path.dirname(transcriptPath));
  let recorded = "";
  try {
    recorded = fs
      .readFileSync(path.join(projectDir, ".project_root"), "utf8")
      .trim();
  } catch {}
  if (path.isAbsolute(recorded)) return recorded;
  const listed = [
    ...(config.sync_projects ?? []),
    ...(config.sync_excluded ?? []),
    ...managedExcludedPaths(),
    ...(config.excluded_paths ?? "")
      .split(",")
      .map((p) => p.trim())
      .filter((p) => p.length > 0),
  ];
  return (
    listed
      .map((folder) => path.resolve(folder))
      .find(
        (folder) =>
          createHash("sha256").update(folder).digest("hex") ===
          path.basename(projectDir),
      ) ?? null
  );
}

export function captureTranscriptMapping(
  sessionId: string,
  cache: ConversationCache,
  keys: readonly string[] = [sessionId],
): (created: string) => string {
  checkTranscriptDeadline();
  const snapshot = keys.map((key) => [key, cache[key]] as const);
  return (created) => {
    checkTranscriptDeadline();
    if (snapshot.some(([key, value]) => cache[key] !== value)) {
      transcriptRetries.add(sessionId);
      throw new TranscriptIngestRetry(
        `Transcript ${sessionId} conversation mapping changed during creation`,
      );
    }
    return snapshot.find(([, value]) => !!value)?.[1] ?? created;
  };
}

export function assertTranscriptAuthority(
  sessionId: string,
  conversationId: string | undefined,
  cache: ConversationCache,
  keys: readonly string[] = [sessionId],
): void {
  checkTranscriptDeadline();
  if (keys.some((key) => cache[key] !== conversationId)) {
    transcriptRetries.add(sessionId);
    throw new TranscriptIngestRetry(
      `Transcript ${sessionId} conversation mapping changed`,
    );
  }
}

export function transcriptCountReplaced(
  result: object,
  count: number,
): boolean {
  const source = ingestSource(result);
  if (!source) throw new Error("unknown transcript count source");
  const ledger = getSyncRecord(source.file),
    previous = ledger?.sourceGeneration;
  return !!(
    previous?.client === source.client &&
    previous.sessionId === source.sessionId &&
    previous.unit === "count" &&
    previous.watermark === count &&
    ledger?.lastSyncedPosition === count &&
    !samePersistedFile(previous, source.identity)
  );
}

export async function commitTranscriptIngest(
  result: { messages: RawMessage[] },
  sessionId: string,
  conversationId: string | undefined,
  cache: ConversationCache,
  commit: () => void,
  keys: readonly string[] = [sessionId],
  signatureState?: ReadonlyMap<string, string>,
  consumedMessages: RawMessage[] = result.messages,
): Promise<void> {
  const source = ingestSource(result);
  if (!source) throw new Error("unknown transcript source commit");
  // A whole-file delta pass (pi, grok, muse, a cursor .jsonl, every cloud
  // agent mirror) hands its synced signatures in, and its ledger keeps their
  // watermark so a restarted daemon can prove what it synced (restoreSyncedSignatures).
  const unit = signatureState
    ? "signatures"
    : ["claude", "cursor", "codex"].includes(source.client)
      ? "bytes"
      : "count";
  const currentWatermark = () =>
    source.client === "gemini"
      ? (geminiSyncedCounts.get(source.file) ?? 0)
      : source.client === "opencode"
        ? (opencodeSyncedCounts.get(sessionId) ?? 0)
        : getPosition(source.file);
  const priorSignatures =
    piSyncedSigs.get(source.file) ?? new Map<string, string>();
  const before =
    unit === "signatures"
      ? await transcriptSignatureWatermark(priorSignatures)
      : currentWatermark();
  const nextSignatures =
    unit === "signatures"
      ? await transcriptSignatureWatermark(signatureState ?? priorSignatures)
      : undefined;
  const settledWatermark =
    unit === "signatures"
      ? await transcriptSignatureWatermark(signatureState ?? priorSignatures, 1)
      : undefined;
  const ledger = getSyncRecord(source.file),
    previous = ledger?.sourceGeneration;
  const paired =
    previous?.client === source.client &&
    previous.sessionId === sessionId &&
    previous.unit === unit &&
    previous.watermark === before &&
    (unit === "signatures"
      ? ledger?.lastSyncedPosition === 0
      : ledger?.lastSyncedPosition === before);
  const same = paired && samePersistedFile(previous, source.identity);
  const prefixProven =
    (unit === "signatures" ? priorSignatures.size === 0 : before === 0) ||
    !!(same && previous.prefixProven);
  assertTranscriptAuthority(sessionId, conversationId, cache, keys);
  await validateTranscriptIngest(result);
  assertTranscriptAuthority(sessionId, conversationId, cache, keys);
  commit();
  const watermark = nextSignatures ?? currentWatermark();
  updateSyncRecord(source.file, {
    lastSyncedAt: Date.now(),
    lastSyncedPosition: unit === "signatures" ? 0 : (watermark as number),
    conversationId,
    sourceGeneration: {
      client: source.client,
      sessionId,
      dev: source.identity.dev,
      ino: source.identity.ino,
      birthtimeMs: source.identity.birthtimeMs,
      unit,
      watermark,
      settledWatermark,
      prefixProven,
    },
  });
  const consumed = new Set<string>();
  for (let i = 0; i < consumedMessages.length; i++) {
    const record = ingestRecord(consumedMessages[i]);
    if (record) consumed.add(record.key);
    if (i % 128 === 127)
      await new Promise<void>((resolve) => setImmediate(resolve));
  }
  await transcriptWriter.retireConsumed(sessionId, consumed);
}

export type RawMessage = {
  uuid?: string;
  role: string;
  content: string;
  timestamp: number;
  thinking?: string;
  toolCalls?: any;
  toolResults?: any;
  images?: any;
  files?: any;
  subtype?: string;
  model?: string;
};

export const liveTranscriptRetries = new LiveTranscriptRetries(log);

export function syncLiveMessages(
  messages: RawMessage[],
  conversation: string,
  service: SyncService,
  retry: RetryQueue,
  turn?: string,
  onSettled?: () => void,
) {
  return liveTranscriptRetries.send({
    conversation,
    turn,
    count: messages.length,
    bytes: Buffer.byteLength(JSON.stringify(messages)),
    send: () =>
      transcriptWriter.syncBatch(messages, conversation, service, retry),
    onSettled,
  });
}

// How many bounded passes one invocation will chain (with an event-loop yield
// between each) before deferring to the next file-watch event / watchdog. Drains up
// to SYNC_BYTES_PER_PASS * this per trigger — kept at 24MB, matching the old
// 4MB x 6 — so a large idle backlog catches up just as fast, in smaller bites.
export const MAX_SYNC_CONTINUATIONS = 24;

/**
 * Drain any remaining known backlog in bounded passes instead of waiting for
 * the next file watch event or the 5 minute watchdog. The caller has already
 * advanced its position, so each continuation is durable forward progress.
 * The setImmediate lets queued work (heartbeats, deliveries, timers) run
 * between passes: each pass parses one window synchronously, and chaining
 * them back to back is what turned big backlogs into event loop freezes.
 */
export async function continueSyncPass(
  lastPosition: number,
  bytesConsumed: number,
  size: number,
  depth: number,
  next: () => Promise<void>,
): Promise<void> {
  if (!(bytesConsumed > 0 && lastPosition + bytesConsumed < size)) return;
  if (depth >= MAX_SYNC_CONTINUATIONS)
    throw new TranscriptIngestRetry(
      "Transcript continuation budget retains unread data",
    );
  await new Promise((resolve) => setImmediate(resolve));
  await next();
}

/**
 * The stat every ingest pass starts with. Null means this pass has nothing
 * to do: the file is unreadable for now (logged; the next watch event
 * retries) or gone (logged, so the InvalidateSync backoff completes instead
 * of throwing ENOENT forever, which turned a deleted transcript into a
 * permanent retry loop). A shrink is a rotation and resets to the start.
 */
export async function ingestStat(
  filePath: string,
  lastPosition: number,
  client: string,
  sessionId: string,
): Promise<{
  size: number;
  lastPosition: number;
  identity: ReturnType<typeof ingestIdentity>;
} | null> {
  let size: number, identity: ReturnType<typeof ingestIdentity>;
  try {
    identity = ingestIdentity(await fs.promises.stat(filePath));
    const ledger = getSyncRecord(filePath);
    const saved = ledger?.sourceGeneration;
    const previous =
      saved?.client === client &&
      saved.sessionId === sessionId &&
      saved.unit === "bytes" &&
      saved.watermark === lastPosition &&
      ledger?.lastSyncedPosition === lastPosition
        ? saved
        : undefined;
    size = identity.size;
    if (previous && !samePersistedFile(previous, identity)) {
      lastPosition = 0;
      setPosition(filePath, 0);
      codexModelPositions.delete(filePath);
    }
    if (
      lastPosition > 0 &&
      size >= lastPosition &&
      ["claude", "codex", "cursor"].includes(client)
    ) {
      const fd = await fs.promises.open(filePath, "r");
      try {
        const byte = Buffer.alloc(1);
        const { bytesRead } = await fd.read(byte, 0, 1, lastPosition - 1);
        if (bytesRead !== 1 || byte[0] !== 0x0a) {
          log(
            `Transcript cursor no longer starts a complete record for ${sessionId}: position=${lastPosition}. Replaying from start.`,
          );
          lastPosition = 0;
          setPosition(filePath, 0);
          codexModelPositions.delete(filePath);
        }
      } finally {
        await fd.close();
      }
    }
  } catch (err: any) {
    if (err.code === "EACCES" || err.code === "EPERM") {
      log(
        `Warning: Permission denied reading ${filePath}. Will retry when permissions are restored.`,
      );
      transcriptRetryOwners.defer(path.resolve(filePath), sessionId);
      return null;
    }
    if (err.code === "ENOENT") {
      log(`Transcript ${filePath} no longer exists; nothing to sync.`);
      return null;
    }
    throw err;
  }
  if (size < lastPosition) {
    log(
      `File rotation detected for ${filePath}: size=${size} < position=${lastPosition}. Resetting to start.`,
    );
    setPosition(filePath, 0);
    lastPosition = 0;
  }
  return { size, lastPosition, identity };
}

export function assertTranscriptReadGeneration(
  result: object,
  identity: ReturnType<typeof ingestIdentity>,
): void {
  const source = ingestSource(result);
  if (!source) throw new Error("unknown transcript read generation");
  if (!sameIngestFile(identity, source.identity)) {
    checkTranscriptDeadline();
    if (getPosition(source.file) === source.offset) setPosition(source.file, 0);
    throw new TranscriptIngestRetry(
      "Transcript generation changed after offset lookup",
    );
  }
}

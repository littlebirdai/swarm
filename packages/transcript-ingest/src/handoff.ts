import { resolve } from "node:path";
import type {
  CursorDatabaseEventLike,
  CursorTranscriptEventLike,
  DirEventWatcherLike,
  SessionEventLike,
  TranscriptCandidate,
  TranscriptDebounceOptions,
  TranscriptDirEventLike,
  TranscriptInvalidator,
  TranscriptRetryOwnerRegistry,
  TranscriptRetrySource,
  TranscriptWatcherHandoffHost,
} from "./types";

export const HEARTBEAT_INTERVAL_MS = 30_000;

export function transcriptEventHeld(
  host: Pick<
    TranscriptWatcherHandoffHost,
    "isAuthExpired" | "isSyncPaused" | "log"
  >,
  what: string,
  sessionId: string,
): boolean {
  if (host.isAuthExpired()) return true;
  if (!host.isSyncPaused()) return false;
  host.log(`Sync paused, skipping ${what}: ${sessionId}`);
  return true;
}

export function transcriptRetrySync(
  syncs: Map<string, TranscriptInvalidator>,
  key: string,
  source: TranscriptRetrySource,
  pass: () => Promise<unknown>,
  owners: TranscriptRetryOwnerRegistry,
  debounceMs: TranscriptDebounceOptions,
): TranscriptInvalidator {
  return (
    syncs.get(key) ??
    owners.create(
      syncs,
      key,
      source,
      async () => {
        await pass();
      },
      debounceMs,
    )
  );
}

export function claudeTranscriptRetrySync(
  host: TranscriptWatcherHandoffHost,
  syncs: Map<string, TranscriptInvalidator>,
  filePath: string,
  sessionId: string,
  projectPath: string,
): TranscriptInvalidator {
  return transcriptRetrySync(
    syncs,
    filePath,
    { client: "claude", file: resolve(filePath), sessionId },
    () => host.syncClaudeTranscript(filePath, sessionId, projectPath),
    host.retryOwners,
    host.debounceMs,
  );
}

export function cursorDatabaseRetrySync(
  host: TranscriptWatcherHandoffHost,
  syncs: Map<string, TranscriptInvalidator>,
  event: CursorDatabaseEventLike,
): TranscriptInvalidator {
  return transcriptRetrySync(
    syncs,
    event.dbPath,
    {
      client: "cursorDb",
      file: resolve(event.dbPath),
      sessionId: event.sessionId,
    },
    () =>
      host.syncCursorDatabase(
        event.dbPath,
        event.sessionId,
        event.workspacePath,
      ),
    host.retryOwners,
    host.debounceMs,
  );
}

export async function handleTranscriptFileEvent(
  host: TranscriptWatcherHandoffHost,
  event: { sessionId: string; filePath: string },
  label: string,
  syncs: Map<string, TranscriptInvalidator>,
  client: string,
  findWorkspacePath: () => Promise<string | null>,
  pass: () => Promise<void>,
): Promise<void> {
  const filePath = event.filePath;
  host.onWatcherEvent(Date.now());

  if (transcriptEventHeld(host, `${label} transcript`, event.sessionId)) return;

  const refusal = host.scopeRefusal(
    await findWorkspacePath(),
    host.launchedTranscript(event.sessionId),
  );
  if (refusal) {
    host.log(`Skipping ${label} transcript ${event.sessionId}: ${refusal}`);
    return;
  }

  transcriptRetrySync(
    syncs,
    filePath,
    { client, file: resolve(filePath), sessionId: event.sessionId },
    pass,
    host.retryOwners,
    host.debounceMs,
  ).invalidate();
}

export function handleCursorTranscriptEvent(
  host: TranscriptWatcherHandoffHost,
  event: CursorTranscriptEventLike,
  syncs: Map<string, TranscriptInvalidator>,
): Promise<void> {
  return handleTranscriptFileEvent(
    host,
    event,
    "Cursor",
    syncs,
    "cursor",
    () => host.findWorkspacePathForCursorConversation(event.sessionId),
    () => host.syncCursorTranscript(event.filePath, event.sessionId),
  ).catch((error) =>
    host.logError(`Cursor transcript event failed (${event.filePath})`, error),
  );
}

export async function syncStaleCursorTranscript(
  host: TranscriptWatcherHandoffHost,
  filePath: string,
): Promise<void> {
  const sessionId = host.cursorTranscriptSessionId(filePath);
  if (
    host.scopeRefusal(
      await host.findWorkspacePathForCursorConversation(sessionId),
      host.launchedTranscript(sessionId),
    )
  )
    return;
  host.log(`Watchdog: Syncing stale Cursor transcript ${sessionId}`);
  await host.syncCursorTranscript(filePath, sessionId);
}

export function handleCursorDatabaseEvent(
  host: TranscriptWatcherHandoffHost,
  event: CursorDatabaseEventLike,
  syncs: Map<string, TranscriptInvalidator>,
): void {
  if (transcriptEventHeld(host, "Cursor session", event.sessionId)) return;
  const refusal = host.scopeRefusal(
    event.workspacePath,
    host.launchedTranscript(event.sessionId),
  );
  if (refusal) {
    host.log(`Skipping Cursor session ${event.sessionId}: ${refusal}`);
    return;
  }
  cursorDatabaseRetrySync(host, syncs, event).invalidate();
}

export function registerTranscriptDirWatcher(
  host: TranscriptWatcherHandoffHost,
  watcher: DirEventWatcherLike,
  label: string,
  pass: (event: TranscriptDirEventLike) => Promise<unknown>,
  watchers: DirEventWatcherLike[],
  dirSyncs: Map<string, TranscriptInvalidator> = new Map(),
): Map<string, TranscriptInvalidator> {
  watcher.on("ready", () => {
    host.log(`${label} watcher ready`);
  });
  watcher.on("session", (event) => {
    if (transcriptEventHeld(host, `${label} session`, event.sessionId)) return;
    const file =
      label === "OpenCode" ? host.opencodeDbPath() : resolve(event.filePath);
    transcriptRetrySync(
      dirSyncs,
      event.filePath,
      { client: label.toLowerCase(), file, sessionId: event.sessionId },
      () => pass(event),
      host.retryOwners,
      host.debounceMs,
    ).invalidate();
  });
  watcher.on("error", (error: Error) => {
    host.logError(`${label} watcher error`, error);
  });
  watchers.push(watcher);
  watcher.start();
  return dirSyncs;
}

export function heartbeatTick(
  retryOwners: Pick<TranscriptRetryOwnerRegistry, "drain">,
  heartbeat: () => Promise<void>,
): void {
  retryOwners.drain();
  heartbeat().catch(() => {});
}

export function createClaudeTranscriptHandler(
  host: TranscriptWatcherHandoffHost,
  syncs: Map<string, TranscriptInvalidator>,
) {
  const canonicalTranscripts = new Map<string, TranscriptCandidate>();
  const projectDirExists = new Map<string, boolean>();
  return (event: SessionEventLike): void => {
    host.onClaudeActivity?.();
    const filePath = event.filePath;
    host.onWatcherEvent(Date.now());

    if (transcriptEventHeld(host, "session", event.sessionId)) return;

    const projectPath = host.resolveTranscriptProjectPath(
      filePath,
      event.projectPath,
    );

    const refusal = host.scopeRefusal(
      projectPath,
      host.launchedTranscript(event.sessionId, filePath),
    );
    if (refusal) {
      host.log(`Skipping sync for ${refusal}`);
      return;
    }

    if (event.workflowRunId) {
      host.onWorkflowSnapshot(
        filePath,
        event.sessionId,
        event.workflowRunId,
        projectPath,
      );
      return;
    }

    host.onLiveWorkflowFile(filePath, projectPath);

    let projectExists = projectDirExists.get(projectPath);
    if (projectExists === undefined) {
      projectExists = host.directoryExists(projectPath);
      projectDirExists.set(projectPath, projectExists);
    }
    const incoming: TranscriptCandidate = {
      filePath,
      projectPath,
      projectExists,
    };
    const choice = host.chooseSessionTranscript(
      incoming,
      canonicalTranscripts.get(event.sessionId),
    );
    if (choice.action === "skip") {
      const existing = syncs.get(filePath);
      if (existing) {
        existing.stop();
        syncs.delete(filePath);
      }
      host.log(
        `Skipping duplicate transcript for session ${event.sessionId.slice(0, 8)}: ${choice.reason}`,
      );
      return;
    }
    if (choice.supersededFilePath) {
      const stale = syncs.get(choice.supersededFilePath);
      if (stale) {
        stale.stop();
        syncs.delete(choice.supersededFilePath);
      }
    }
    canonicalTranscripts.set(event.sessionId, incoming);
    host.onLearnSessionFile(event.sessionId, filePath);

    claudeTranscriptRetrySync(
      host,
      syncs,
      filePath,
      event.sessionId,
      projectPath,
    ).invalidate();
  };
}

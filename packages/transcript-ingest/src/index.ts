import { makeFacade } from "@codecast/effect-kit/effect";
import {
  TranscriptIngest,
  TranscriptIngestError,
  toLegacyUplinkError,
} from "./effect";
import { transcriptIngestServiceLayer } from "./service-layer";
import type {
  SyncTranscriptUplink,
  TranscriptIngestFacade,
  TranscriptIngestOptions,
  TranscriptSubmission,
} from "./types";

export {
  HEARTBEAT_INTERVAL_MS,
  claudeTranscriptRetrySync,
  createClaudeTranscriptHandler,
  cursorDatabaseRetrySync,
  handleCursorDatabaseEvent,
  handleCursorTranscriptEvent,
  handleTranscriptFileEvent,
  heartbeatTick,
  registerTranscriptDirWatcher,
  syncStaleCursorTranscript,
  transcriptEventHeld,
  transcriptRetrySync,
} from "./handoff";
export type {
  CursorDatabaseEventLike,
  CursorTranscriptEventLike,
  DirEventWatcherLike,
  IngestEnqueueCommand,
  SessionEventLike,
  SyncTranscriptUplink,
  TranscriptCandidate,
  TranscriptChoice,
  TranscriptDeadlineHooks,
  TranscriptDebounceOptions,
  TranscriptDirEventLike,
  TranscriptIngestFacade,
  TranscriptIngestOptions,
  TranscriptInvalidator,
  TranscriptRetryOwnerRegistry,
  TranscriptRetrySource,
  TranscriptSubmission,
  TranscriptUplinkBridge,
  TranscriptUplinkClientLike,
  TranscriptUplinkEvent,
  TranscriptUplinkOpener,
  TranscriptUplinkStartOptions,
  TranscriptUplinkSyncTarget,
  TranscriptWatcherHandoffHost,
} from "./types";
export {
  attachTranscriptUplink,
  isStartupReadFailure,
  replayTranscriptWrite,
  startDaemonTranscriptUplink,
  tryTranscriptUplink,
  withoutDeliveryIds,
} from "./write";

export async function createTranscriptIngestService(
  options: TranscriptIngestOptions = {},
  signal?: AbortSignal,
): Promise<TranscriptIngestFacade> {
  const facade = makeFacade(transcriptIngestServiceLayer(options));
  let service: TranscriptIngest["Service"];
  try {
    service = await facade.run(TranscriptIngest, signal);
  } catch (error) {
    await facade.dispose();
    throw error;
  }
  return {
    submitWrite: (write, callerSignal) =>
      facade.run(service.submitWrite(write), callerSignal),
    waitForReplay: (conversationId, callerSignal) =>
      facade.run(service.waitForReplay(conversationId), callerSignal),
    attachBusUplink: async (sync, report, callerSignal) => {
      let detached = false;
      let stopListening: (() => void) | undefined;
      const detach = (message: string, spoolPath?: string) => {
        if (detached) return;
        detached = true;
        stopListening?.();
        sync.setTranscriptUplink(undefined, binding);
        report(
          new Error(
            `${message}. Transcript writes fell back to legacy${spoolPath ? `. Spool left for inspection at ${spoolPath}` : ""}`,
          ),
        );
      };
      const run = async <T>(call: () => Promise<T>, legacy: T): Promise<T> => {
        if (detached) return legacy;
        try {
          return await call();
        } catch (error) {
          if (
            error instanceof TranscriptIngestError &&
            error.startupReadFailure
          ) {
            detach(error.message, error.spoolPath);
            return legacy;
          }
          if (detached) return legacy;
          throw toLegacyUplinkError(error);
        }
      };
      const binding: SyncTranscriptUplink = {
        submit: (write) =>
          run<TranscriptSubmission>(
            () => facade.run(service.submitWrite(write), callerSignal),
            { status: "legacy" },
          ),
        waitForReplay: (conversationId) =>
          run<void>(
            () =>
              facade.run(service.waitForReplay(conversationId), callerSignal),
            undefined,
          ),
      };
      sync.setTranscriptUplink(binding);
      stopListening = service.onUplinkEvent((event) => {
        if (event.kind === "detach") detach(event.message, event.spoolPath);
        else if (!detached) report(new Error(event.message));
      });
      if (detached) stopListening();
    },
    enqueue: (command, callerSignal) =>
      facade.run(service.enqueue(command), callerSignal),
    drain: (callerSignal) => facade.run(service.drain(), callerSignal),
    stop: (key, callerSignal) => facade.run(service.stop(key), callerSignal),
    handleClaudeSessionEvent: (event) =>
      service.handleClaudeSessionEvent(event),
    findClaudeSync: (filePath) => service.findClaudeSync(filePath),
    scheduleClaudeTranscript: (filePath, sessionId, projectPath, syncs) =>
      service.scheduleClaudeTranscript(filePath, sessionId, projectPath, syncs),
    handleTranscriptFileEvent: (
      event,
      label,
      client,
      findWorkspacePath,
      pass,
      syncs,
    ) =>
      service.handleTranscriptFileEvent(
        event,
        label,
        client,
        findWorkspacePath,
        pass,
        syncs,
      ),
    handleCursorTranscriptEvent: (event, syncs) =>
      service.handleCursorTranscriptEvent(event, syncs),
    syncStaleCursorTranscript: (filePath) =>
      service.syncStaleCursorTranscript(filePath),
    handleCursorDatabaseEvent: (event, syncs) =>
      service.handleCursorDatabaseEvent(event, syncs),
    registerDirWatcher: (watcher, label, pass, watchers) =>
      service.registerDirWatcher(watcher, label, pass, watchers),
    stopAllSyncs: () => service.stopAllSyncs(),
    dispose: () => facade.dispose(),
  };
}

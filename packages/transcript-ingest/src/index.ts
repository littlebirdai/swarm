import { makeFacade } from "@codecast/effect-kit/effect";
import * as Effect from "effect/Effect";
import { TranscriptIngest, toLegacyUplinkError } from "./effect";
import { transcriptIngestServiceLayer } from "./service-layer";
import type {
  SyncTranscriptUplink,
  TranscriptIngestFacade,
  TranscriptIngestOptions,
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
  let service: Effect.Effect.Success<typeof TranscriptIngest>;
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
      const binding: SyncTranscriptUplink = {
        submit: async (write) => {
          if (detached) return { status: "legacy" };
          try {
            return await facade.run(service.submitWrite(write), callerSignal);
          } catch (error) {
            if (detached) return { status: "legacy" };
            throw toLegacyUplinkError(error);
          }
        },
        waitForReplay: async (conversationId) => {
          if (detached) return;
          try {
            await facade.run(
              service.waitForReplay(conversationId),
              callerSignal,
            );
          } catch (error) {
            if (detached) return;
            throw toLegacyUplinkError(error);
          }
        },
      };
      service.onDetach((message, spoolPath) => {
        if (detached) return;
        detached = true;
        sync.setTranscriptUplink(undefined, binding);
        report(
          new Error(
            `${message}. Transcript writes fell back to legacy${spoolPath ? `. Spool left for inspection at ${spoolPath}` : ""}`,
          ),
        );
      });
      sync.setTranscriptUplink(binding);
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

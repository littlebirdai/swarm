import {
  sharedBusLayer,
  type SupervisorBusHandle,
} from "@codecast/edge-supervisor/effect";
import { makeFacade } from "@codecast/effect-kit/effect";
import { TranscriptIngest } from "./effect";
import type { RetryQueue } from "./retry-queue";
import { TranscriptRetry, type TranscriptRetryOptions } from "./retry-service";
import { transcriptIngestServiceLayer } from "./service-layer";
import type { TranscriptIngestFacade, TranscriptIngestOptions } from "./types";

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
  TranscriptUplinkClientLike,
  TranscriptUplinkHandle,
  TranscriptUplinkOpener,
  TranscriptUplinkRoute,
  TranscriptUplinkStartOptions,
  TranscriptUplinkSyncTarget,
  TranscriptWatcherHandoffHost,
} from "./types";
export {
  attachTranscriptUplink,
  isStartupReadFailure,
  replayTranscriptWrite,
  startTranscriptUplink,
  tryTranscriptUplink,
  withoutDeliveryIds,
} from "./write";
export { openTranscriptUplinkRoute } from "./uplink-route";
export type { TranscriptRetryOptions } from "./retry-service";

export type TranscriptRetryFacade = {
  readonly queue: RetryQueue;
  dispose(): Promise<void>;
};

export async function startTranscriptRetry(
  options: TranscriptRetryOptions,
  signal?: AbortSignal,
): Promise<TranscriptRetryFacade> {
  const facade = makeFacade(TranscriptRetry.layer(options));
  try {
    const { queue } = await facade.run(TranscriptRetry, signal);
    return { queue, dispose: () => facade.dispose() };
  } catch (error) {
    await facade.dispose();
    throw error;
  }
}

export async function createTranscriptIngestService(
  options: TranscriptIngestOptions & { readonly bus: SupervisorBusHandle },
  signal?: AbortSignal,
): Promise<TranscriptIngestFacade> {
  const { bus, ...serviceOptions } = options;
  const facade = makeFacade(
    transcriptIngestServiceLayer(serviceOptions, sharedBusLayer(bus)),
  );
  let service: TranscriptIngest["Service"];
  try {
    service = await facade.run(TranscriptIngest, signal);
  } catch (error) {
    await facade.dispose();
    throw error;
  }
  return {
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

import type { CursorTranscriptWatcher } from "./cursorTranscriptWatcher.js";
import type { CursorWatcher } from "./cursorWatcher.js";
import type { DaemonExecutionRuntime } from "./execution/runtime-rail.js";
import type { RecursiveWatcher } from "./recursiveWatcher.js";
import type { SessionWatcher } from "./sessionWatcher.js";
import type { TranscriptRetryFacade } from "@codecast/transcript-ingest";
import type { DirEventWatcher } from "./transcriptDirWatcher.js";
import type { startTranscriptIngestLifecycle } from "./transcript-ingest-lifecycle.js";

type IntervalHandle = Parameters<typeof clearInterval>[0];

export type DaemonBootParts = {
  ingestLifecycle?: ReturnType<typeof startTranscriptIngestLifecycle>;
  transcriptRetry?: TranscriptRetryFacade;
  watcher?: SessionWatcher;
  statusWatcher?: RecursiveWatcher;
  statusCleanupInterval?: IntervalHandle;
  watchdogInterval?: IntervalHandle;
  versionCheckInterval?: IntervalHandle;
  reconciliationInterval?: IntervalHandle;
  cursorWatcher?: CursorWatcher;
  cursorTranscriptWatcher?: CursorTranscriptWatcher;
  appServerRecoveryTimer?: IntervalHandle;
  fencedRuntime?: DaemonExecutionRuntime;
  dirEventWatchers?: readonly DirEventWatcher[];
};

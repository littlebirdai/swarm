import {
  DEFAULT_HANDLER_TIMEOUT_MS,
  DEFAULT_MAX_CONCURRENT_HANDLERS,
  SupervisorBus,
  type BusMessage,
} from "@codecast/edge-supervisor/effect";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import { makeCursorEventScheduler } from "./cursor-scheduler";
import {
  claudeTranscriptRetrySync,
  createClaudeTranscriptHandler,
  handleCursorDatabaseEvent,
  handleCursorTranscriptEvent,
  handleTranscriptFileEvent,
  registerTranscriptDirWatcher,
  syncStaleCursorTranscript,
} from "./handoff";
import type {
  CursorDatabaseEventLike,
  CursorTranscriptEventLike,
  DirEventWatcherLike,
  IngestEnqueueCommand,
  SessionEventLike,
  TranscriptDirEventLike,
  TranscriptIngestOptions,
  TranscriptInvalidator,
  TranscriptWatcherHandoffHost,
} from "./types";

export class TranscriptIngest extends Context.Service<
  TranscriptIngest,
  {
    enqueue(command: IngestEnqueueCommand): Effect.Effect<void>;
    drain(): Effect.Effect<void>;
    stop(key?: string): Effect.Effect<void>;
    handleClaudeSessionEvent(event: SessionEventLike): void;
    findClaudeSync(filePath: string): TranscriptInvalidator | undefined;
    scheduleClaudeTranscript(
      filePath: string,
      sessionId: string,
      projectPath: string,
      syncs?: Map<string, TranscriptInvalidator>,
    ): TranscriptInvalidator;
    handleTranscriptFileEvent(
      event: { sessionId: string; filePath: string },
      label: string,
      client: string,
      findWorkspacePath: () => Promise<string | null>,
      pass: () => Promise<void>,
      syncs?: Map<string, TranscriptInvalidator>,
    ): Promise<void>;
    handleCursorTranscriptEvent(
      event: CursorTranscriptEventLike,
      syncs?: Map<string, TranscriptInvalidator>,
    ): Promise<void>;
    syncStaleCursorTranscript(filePath: string): Promise<void>;
    handleCursorDatabaseEvent(
      event: CursorDatabaseEventLike,
      syncs?: Map<string, TranscriptInvalidator>,
    ): void;
    registerDirWatcher(
      watcher: DirEventWatcherLike,
      label: string,
      pass: (event: TranscriptDirEventLike) => Promise<unknown>,
      watchers: DirEventWatcherLike[],
    ): void;
    stopAllSyncs(): void;
  }
>()("@codecast/transcript-ingest/TranscriptIngest") {
  static layer(options: TranscriptIngestOptions = {}) {
    return Layer.effect(
      TranscriptIngest,
      Effect.gen(function* () {
        const bus = yield* SupervisorBus;
        const subscription = yield* bus.subscribe([
          "ingest.transcript.enqueue",
          "ingest.transcript.drain",
          "ingest.transcript.stop",
        ]);
        const host = options.host;
        const claudeSyncs = new Map<string, TranscriptInvalidator>();
        const cursorSyncs = new Map<string, TranscriptInvalidator>();
        const cursorDbSyncs = new Map<string, TranscriptInvalidator>();
        const cloudSyncs = new Map<string, TranscriptInvalidator>();
        const dirSyncMaps: Array<Map<string, TranscriptInvalidator>> = [];
        const scope = yield* Effect.scope;

        const stopSyncMap = (syncs: Map<string, TranscriptInvalidator>) => {
          for (const sync of syncs.values()) sync.stop();
          syncs.clear();
        };

        const stopAllSyncs = () => {
          stopSyncMap(claudeSyncs);
          stopSyncMap(cursorSyncs);
          stopSyncMap(cursorDbSyncs);
          stopSyncMap(cloudSyncs);
          for (const map of dirSyncMaps) stopSyncMap(map);
        };

        yield* Effect.addFinalizer(() => Effect.sync(stopAllSyncs));

        const requireHost = (): TranscriptWatcherHandoffHost => {
          if (!host)
            throw new Error("TranscriptIngest watcher host unavailable");
          return host;
        };

        const claudeHandler = host
          ? createClaudeTranscriptHandler(host, claudeSyncs)
          : undefined;

        const enqueue = Effect.fn("TranscriptIngest.enqueue")(function* (
          command: IngestEnqueueCommand,
        ) {
          yield* bus
            .publish({
              kind: "ingest.transcript.enqueue",
              ...command,
            })
            .pipe(Effect.catch(() => Effect.void));
        });

        const drain = Effect.fn("TranscriptIngest.drain")(function* () {
          yield* bus
            .publish({ kind: "ingest.transcript.drain" })
            .pipe(Effect.catch(() => Effect.void));
        });

        const stop = Effect.fn("TranscriptIngest.stop")(function* (
          key?: string,
        ) {
          yield* bus
            .publish({
              kind: "ingest.transcript.stop",
              ...(key ? { key } : {}),
            })
            .pipe(Effect.catch(() => Effect.void));
        });

        const guarded = (label: string, run: () => void) =>
          Effect.try({
            try: run,
            catch: (error) => error,
          }).pipe(
            Effect.catch((error) =>
              Effect.sync(() => host?.logError(label, error)),
            ),
          );

        const stopKey = (key: string | undefined) => {
          if (!key) {
            stopAllSyncs();
            return;
          }
          for (const map of [
            claudeSyncs,
            cursorSyncs,
            cursorDbSyncs,
            cloudSyncs,
            ...dirSyncMaps,
          ]) {
            const found = map.get(key);
            if (found) {
              found.stop();
              map.delete(key);
            }
          }
        };

        const cursorEvents = host
          ? makeCursorEventScheduler({
              scope,
              maxActive:
                options.cursorEventLimits?.maxConcurrent ??
                DEFAULT_MAX_CONCURRENT_HANDLERS,
              timeoutMs:
                options.cursorEventLimits?.handlerTimeoutMs ??
                DEFAULT_HANDLER_TIMEOUT_MS,
              run: (event) =>
                handleCursorTranscriptEvent(host, event, cursorSyncs),
              log: host.log,
            })
          : undefined;

        const dispatchBusCommand = (message: BusMessage) => {
          switch (message.kind) {
            case "ingest.transcript.drain":
              return guarded("Transcript ingest drain failed", () =>
                host?.retryOwners.drain(),
              );
            case "ingest.transcript.stop":
              return guarded("Transcript ingest stop failed", () =>
                stopKey(message.key),
              );
            case "ingest.transcript.enqueue": {
              if (!host) return Effect.void;
              const label = `Transcript ingest enqueue failed (${message.file_path})`;
              switch (message.source) {
                case "claude":
                  return guarded(label, () =>
                    claudeHandler?.({
                      sessionId: message.session_id,
                      filePath: message.file_path,
                      projectPath: message.project_path ?? "",
                    }),
                  );
                case "hook":
                  return guarded(label, () =>
                    claudeTranscriptRetrySync(
                      host,
                      claudeSyncs,
                      message.file_path,
                      message.session_id,
                      message.project_path ?? "",
                    ).invalidate(),
                  );
                case "cursor":
                  return (
                    cursorEvents?.enqueue({
                      sessionId: message.session_id,
                      filePath: message.file_path,
                    }) ?? Effect.void
                  );
                case "cursor_db":
                  return guarded(label, () =>
                    handleCursorDatabaseEvent(
                      host,
                      {
                        dbPath: message.file_path,
                        sessionId: message.session_id,
                        workspacePath: message.project_path ?? "",
                      },
                      cursorDbSyncs,
                    ),
                  );
              }
              return Effect.void;
            }
            default:
              return Effect.void;
          }
        };

        yield* Effect.forkScoped(
          Effect.forever(
            Effect.gen(function* () {
              const message = yield* PubSub.take(subscription);
              yield* dispatchBusCommand(message);
            }),
          ),
          { startImmediately: true },
        );

        return TranscriptIngest.of({
          enqueue,
          drain,
          stop,
          handleClaudeSessionEvent: (event) => {
            if (!claudeHandler)
              throw new Error("TranscriptIngest watcher host unavailable");
            claudeHandler(event);
          },
          findClaudeSync: (filePath) => claudeSyncs.get(filePath),
          scheduleClaudeTranscript: (filePath, sessionId, projectPath, syncs) =>
            claudeTranscriptRetrySync(
              requireHost(),
              syncs ?? claudeSyncs,
              filePath,
              sessionId,
              projectPath,
            ),
          handleTranscriptFileEvent: (
            event,
            label,
            client,
            findWorkspacePath,
            pass,
            syncs,
          ) =>
            handleTranscriptFileEvent(
              requireHost(),
              event,
              label,
              syncs ?? cloudSyncs,
              client,
              findWorkspacePath,
              pass,
            ),
          handleCursorTranscriptEvent: (event, syncs) =>
            handleCursorTranscriptEvent(
              requireHost(),
              event,
              syncs ?? cursorSyncs,
            ),
          syncStaleCursorTranscript: (filePath) =>
            syncStaleCursorTranscript(requireHost(), filePath),
          handleCursorDatabaseEvent: (event, syncs) =>
            handleCursorDatabaseEvent(
              requireHost(),
              event,
              syncs ?? cursorDbSyncs,
            ),
          registerDirWatcher: (watcher, label, pass, watchers) => {
            dirSyncMaps.push(
              registerTranscriptDirWatcher(
                requireHost(),
                watcher,
                label,
                pass,
                watchers,
              ),
            );
          },
          stopAllSyncs,
        });
      }),
    );
  }
}

export { SupervisorBus } from "@codecast/edge-supervisor/effect";
export {
  TranscriptUplinkBridge,
  TranscriptUplinkBridgeError,
  UPLINK_REQUEST_TIMEOUT_MS,
} from "./uplink-bridge";
export { TranscriptRetry, type TranscriptRetryOptions } from "./retry-service";

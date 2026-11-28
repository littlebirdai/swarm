import { randomUUID } from "node:crypto";
import type { TranscriptAppendWrite } from "@codecast/edge-contract";
import {
  SupervisorBus,
  type TranscriptUplinkBusError,
} from "@codecast/edge-supervisor/effect";
import * as Context from "effect/Context";
import { TaggedError } from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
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
  TranscriptSubmission,
  TranscriptWatcherHandoffHost,
} from "./types";

export class TranscriptIngestError extends TaggedError(
  "TranscriptIngestError",
)<{
  readonly message: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly fallbackAllowed?: boolean;
  readonly credentialRejected?: boolean;
  readonly spoolPath?: string;
  readonly startupReadFailure?: boolean;
}> {}

function toIngestError(error: TranscriptUplinkBusError): TranscriptIngestError {
  return new TranscriptIngestError({
    message: error.message,
    retryable: error.retryable,
    ...(error.retry_after_ms === undefined
      ? {}
      : { retryAfterMs: error.retry_after_ms }),
    ...(error.fallback_allowed === undefined
      ? {}
      : { fallbackAllowed: error.fallback_allowed }),
    ...(error.credential_rejected === undefined
      ? {}
      : { credentialRejected: error.credential_rejected }),
    ...(error.spool_path === undefined ? {} : { spoolPath: error.spool_path }),
    ...(error.startup_read_failure === undefined
      ? {}
      : { startupReadFailure: error.startup_read_failure }),
  });
}

export function toLegacyUplinkError(error: unknown): Error {
  if (error instanceof TranscriptIngestError) {
    const err = new Error(error.message) as Error & {
      retryable?: boolean;
      retryAfterMs?: number;
      fallbackAllowed?: boolean;
      credentialRejected?: boolean;
      spoolPath?: string;
      startupReadFailure?: boolean;
    };
    err.retryable = error.retryable;
    if (error.retryAfterMs !== undefined) err.retryAfterMs = error.retryAfterMs;
    if (error.fallbackAllowed !== undefined)
      err.fallbackAllowed = error.fallbackAllowed;
    if (error.credentialRejected !== undefined)
      err.credentialRejected = error.credentialRejected;
    if (error.spoolPath !== undefined) err.spoolPath = error.spoolPath;
    if (error.startupReadFailure !== undefined)
      err.startupReadFailure = error.startupReadFailure;
    return err;
  }
  return error instanceof Error ? error : new Error(String(error));
}

export class TranscriptIngest extends Context.Service<
  TranscriptIngest,
  {
    submitWrite(
      write: TranscriptAppendWrite,
    ): Effect.Effect<TranscriptSubmission, TranscriptIngestError>;
    waitForReplay(
      conversationId: string,
    ): Effect.Effect<void, TranscriptIngestError>;
    enqueue(command: IngestEnqueueCommand): Effect.Effect<void>;
    drain(): Effect.Effect<void>;
    stop(key?: string): Effect.Effect<void>;
    onDetach(
      listener: (message: string, spoolPath?: string) => void,
    ): () => void;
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
  static layer(options: Pick<TranscriptIngestOptions, "host"> = {}) {
    return Layer.effect(
      TranscriptIngest,
      Effect.gen(function* () {
        const bus = yield* SupervisorBus;
        const subscription = yield* bus.subscribe();
        const host = options.host;
        const claudeSyncs = new Map<string, TranscriptInvalidator>();
        const cursorSyncs = new Map<string, TranscriptInvalidator>();
        const cursorDbSyncs = new Map<string, TranscriptInvalidator>();
        const cloudSyncs = new Map<string, TranscriptInvalidator>();
        const dirSyncMaps: Array<Map<string, TranscriptInvalidator>> = [];
        const attachedDetachers = new Set<
          (message: string, spoolPath?: string) => void
        >();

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

        const submitWrite = Effect.fn("TranscriptIngest.submitWrite")(
          function* (write: TranscriptAppendWrite) {
            const requestId = randomUUID();
            const reply = yield* bus
              .request(
                {
                  kind: "edge.transcript.append",
                  request_id: requestId,
                  write,
                },
                "edge.transcript.append.result",
                (message) => message.request_id === requestId,
              )
              .pipe(
                Effect.mapError(
                  (error) =>
                    new TranscriptIngestError({
                      message: error.message,
                      retryable: true,
                    }),
                ),
              );
            if (reply.ok) return reply.submission;
            return yield* toIngestError(reply);
          },
        );

        const waitForReplay = Effect.fn("TranscriptIngest.waitForReplay")(
          function* (conversationId: string) {
            const requestId = randomUUID();
            const reply = yield* bus
              .request(
                {
                  kind: "edge.transcript.replay.wait",
                  request_id: requestId,
                  conversation_id: conversationId,
                },
                "edge.transcript.replay.wait.result",
                (message) => message.request_id === requestId,
              )
              .pipe(
                Effect.mapError(
                  (error) =>
                    new TranscriptIngestError({
                      message: error.message,
                      retryable: true,
                    }),
                ),
              );
            if (!reply.ok) return yield* toIngestError(reply);
          },
        );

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

        const dispatchBusCommand = Effect.fn(
          "TranscriptIngest.dispatchBusCommand",
        )(function* (
          message:
            | {
                readonly kind: "ingest.transcript.enqueue";
                readonly source: IngestEnqueueCommand["source"];
                readonly client: string;
                readonly key: string;
                readonly session_id: string;
                readonly file_path: string;
                readonly project_path?: string;
              }
            | { readonly kind: "ingest.transcript.drain" }
            | { readonly kind: "ingest.transcript.stop"; readonly key?: string }
            | {
                readonly kind: "edge.transcript.uplink.detach";
                readonly message: string;
                readonly spool_path?: string;
              },
        ) {
          switch (message.kind) {
            case "edge.transcript.uplink.detach":
              yield* Effect.sync(() => {
                for (const detach of attachedDetachers) {
                  detach(message.message, message.spool_path);
                }
              });
              break;
            case "ingest.transcript.drain":
              yield* Effect.sync(() => {
                host?.retryOwners.drain();
              });
              break;
            case "ingest.transcript.stop":
              yield* Effect.sync(() => {
                if (!message.key) {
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
                  const found = map.get(message.key);
                  if (found) {
                    found.stop();
                    map.delete(message.key);
                  }
                }
              });
              break;
            case "ingest.transcript.enqueue":
              if (!host) break;
              if (message.source === "claude") {
                yield* Effect.sync(() => {
                  claudeHandler?.({
                    sessionId: message.session_id,
                    filePath: message.file_path,
                    projectPath: message.project_path ?? "",
                  });
                });
              } else if (message.source === "hook") {
                yield* Effect.sync(() => {
                  claudeTranscriptRetrySync(
                    host,
                    claudeSyncs,
                    message.file_path,
                    message.session_id,
                    message.project_path ?? "",
                  ).invalidate();
                });
              } else if (message.source === "cursor") {
                yield* Effect.tryPromise({
                  try: () =>
                    handleCursorTranscriptEvent(
                      host,
                      {
                        sessionId: message.session_id,
                        filePath: message.file_path,
                      },
                      cursorSyncs,
                    ),
                  catch: () => undefined,
                }).pipe(Effect.catch(() => Effect.void));
              } else if (message.source === "cursor_db") {
                yield* Effect.sync(() => {
                  handleCursorDatabaseEvent(
                    host,
                    {
                      dbPath: message.file_path,
                      sessionId: message.session_id,
                      workspacePath: message.project_path ?? "",
                    },
                    cursorDbSyncs,
                  );
                });
              }
              break;
          }
        });

        yield* Effect.forkScoped(
          Effect.forever(
            Effect.gen(function* () {
              const message = yield* PubSub.take(subscription);
              if (
                message.kind === "edge.transcript.uplink.detach" ||
                message.kind === "ingest.transcript.drain" ||
                message.kind === "ingest.transcript.stop" ||
                message.kind === "ingest.transcript.enqueue"
              ) {
                yield* dispatchBusCommand(message);
              }
            }),
            { disableYield: true },
          ),
          { startImmediately: true },
        );

        const onDetach = (
          listener: (message: string, spoolPath?: string) => void,
        ) => {
          attachedDetachers.add(listener);
          return () => {
            attachedDetachers.delete(listener);
          };
        };

        return TranscriptIngest.of({
          submitWrite,
          waitForReplay,
          enqueue,
          drain,
          stop,
          onDetach,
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

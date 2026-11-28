import {
  SupervisorBus,
  makeHandlerPool,
  transcriptUplinkBusError,
  transcriptUplinkDetach,
  type BusMessage,
  type HandlerLimits,
  type TranscriptUplinkBusError,
  type TranscriptUplinkFailureFields,
} from "@codecast/edge-supervisor/effect";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import type { TranscriptSubmission, TranscriptUplinkBridge } from "./types";
import { isStartupReadFailure } from "./write";

function mapBridgeFailure(error: unknown): TranscriptUplinkBusError {
  const fields =
    typeof error === "object" && error !== null
      ? (error as Omit<TranscriptUplinkFailureFields, "message">)
      : {};
  return transcriptUplinkBusError({
    ...fields,
    message: error instanceof Error ? error.message : String(error),
  });
}

const bridgeBusy: TranscriptUplinkBusError = {
  ok: false,
  retryable: true,
  message: "Transcript uplink bridge busy",
  retry_after_ms: 250,
};

export function transcriptIngestBridgeLayer(
  uplink: TranscriptUplinkBridge | undefined,
  limits?: HandlerLimits,
) {
  if (!uplink) return Layer.empty;
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const bus = yield* SupervisorBus;
      const subscription = yield* bus.subscribe();
      const pool = makeHandlerPool(limits);
      const publishQuietly = (message: BusMessage) =>
        bus.publish(message).pipe(Effect.catch(() => Effect.void));

      let detached = false;
      let closing: Promise<void> | undefined;
      const closeOnce = () => {
        if (!uplink.close) return Promise.resolve();
        closing ??= uplink.close().catch(() => {});
        return closing;
      };
      yield* Effect.addFinalizer(() => Effect.promise(closeOnce));

      const detach = (error: Error & { spoolPath?: string }) =>
        Effect.suspend(() => {
          if (detached) return Effect.void;
          detached = true;
          void closeOnce();
          return publishQuietly(
            transcriptUplinkDetach(error.message, error.spoolPath),
          );
        });

      if (uplink.start) {
        const start = uplink.start;
        yield* Effect.forkScoped(
          Effect.tryPromise({
            try: () => start(),
            catch: (error) => error,
          }).pipe(
            Effect.catch((error) =>
              isStartupReadFailure(error)
                ? detach(error)
                : publishQuietly({
                    kind: "edge.transcript.uplink.report",
                    message:
                      error instanceof Error ? error.message : String(error),
                  }),
            ),
          ),
        );
      }

      const serve = <T>(
        run: (signal: AbortSignal) => Promise<T>,
        legacy: T,
        reply: (
          result:
            | { readonly ok: true; readonly value: T }
            | TranscriptUplinkBusError,
        ) => BusMessage,
        busy: BusMessage,
      ) =>
        pool.dispatch(
          Effect.suspend(() =>
            detached
              ? Effect.succeed(legacy)
              : Effect.tryPromise({
                  try: run,
                  catch: (error) => error,
                }).pipe(
                  Effect.catch((error) =>
                    isStartupReadFailure(error)
                      ? detach(error).pipe(Effect.as(legacy))
                      : Effect.fail(mapBridgeFailure(error)),
                  ),
                ),
          ).pipe(
            Effect.result,
            Effect.flatMap((outcome) =>
              publishQuietly(
                reply(
                  outcome._tag === "Success"
                    ? { ok: true, value: outcome.success }
                    : outcome.failure,
                ),
              ),
            ),
          ),
          publishQuietly(busy),
        );

      yield* Effect.forkScoped(
        Effect.forever(
          Effect.gen(function* () {
            const message = yield* PubSub.take(subscription);
            switch (message.kind) {
              case "edge.transcript.append":
                yield* serve<TranscriptSubmission>(
                  (signal) => uplink.submit(message.write, signal),
                  { status: "legacy" },
                  (result) =>
                    result.ok
                      ? {
                          kind: "edge.transcript.append.result",
                          request_id: message.request_id,
                          ok: true,
                          submission: result.value,
                        }
                      : {
                          kind: "edge.transcript.append.result",
                          request_id: message.request_id,
                          ...result,
                        },
                  {
                    kind: "edge.transcript.append.result",
                    request_id: message.request_id,
                    ...bridgeBusy,
                  },
                );
                break;
              case "edge.transcript.replay.wait":
                yield* serve<void>(
                  (signal) =>
                    uplink.waitForReplay(message.conversation_id, signal),
                  undefined,
                  (result) =>
                    result.ok
                      ? {
                          kind: "edge.transcript.replay.wait.result",
                          request_id: message.request_id,
                          ok: true,
                        }
                      : {
                          kind: "edge.transcript.replay.wait.result",
                          request_id: message.request_id,
                          ...result,
                        },
                  {
                    kind: "edge.transcript.replay.wait.result",
                    request_id: message.request_id,
                    ...bridgeBusy,
                  },
                );
                break;
            }
          }),
          { disableYield: true },
        ),
        { startImmediately: true },
      );
    }),
  );
}

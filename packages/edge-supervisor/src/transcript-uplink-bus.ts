import {
  TranscriptUplink,
  type TranscriptUplinkError,
} from "@codecast/edge-client/effect";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import { SupervisorBus } from "./bus";
import type { BusMessage, TranscriptUplinkBusError } from "./bus-types";
import { makeHandlerPool, type HandlerLimits } from "./handler-pool";

function mapUplinkError(
  error: TranscriptUplinkError,
): TranscriptUplinkBusError {
  return {
    ok: false,
    retryable: error.retryable,
    message: error.message,
    ...(error.retryAfterMs === undefined
      ? {}
      : { retry_after_ms: error.retryAfterMs }),
    ...(error.fallbackAllowed === undefined
      ? {}
      : { fallback_allowed: error.fallbackAllowed }),
    ...(error.credentialRejected === undefined
      ? {}
      : { credential_rejected: error.credentialRejected }),
    ...(error.spoolPath === undefined ? {} : { spool_path: error.spoolPath }),
    ...(error.startupReadFailure === undefined
      ? {}
      : { startup_read_failure: error.startupReadFailure }),
  };
}

const uplinkBusy: TranscriptUplinkBusError = {
  ok: false,
  retryable: true,
  message: "Transcript uplink busy",
  retry_after_ms: 250,
};

export const attachTranscriptUplinkToBus = Effect.fn(
  "EdgeSupervisor.attachTranscriptUplinkToBus",
)(function* (limits?: HandlerLimits) {
  const bus = yield* SupervisorBus;
  const uplink = yield* TranscriptUplink;
  const subscription = yield* bus.subscribe();
  const pool = makeHandlerPool(limits);
  const publishQuietly = (message: BusMessage) =>
    bus.publish(message).pipe(Effect.catch(() => Effect.void));

  const handleOutcome = Effect.fnUntraced(function* <T>(
    effect: Effect.Effect<T, TranscriptUplinkError>,
    reply: (
      result:
        | { readonly ok: true; readonly value: T }
        | TranscriptUplinkBusError,
    ) => BusMessage,
  ) {
    const outcome = yield* Effect.result(effect);
    if (outcome._tag === "Success") {
      yield* publishQuietly(reply({ ok: true, value: outcome.success }));
      return;
    }
    const mapped = mapUplinkError(outcome.failure);
    if (outcome.failure.startupReadFailure) {
      yield* publishQuietly({
        kind: "edge.transcript.uplink.detach",
        message: outcome.failure.message,
        ...(outcome.failure.spoolPath === undefined
          ? {}
          : { spool_path: outcome.failure.spoolPath }),
      });
    }
    yield* publishQuietly(reply(mapped));
  });

  yield* Effect.forkScoped(
    uplink.ready.pipe(
      Effect.catch((error) =>
        error.startupReadFailure
          ? publishQuietly({
              kind: "edge.transcript.uplink.detach",
              message: error.message,
              ...(error.spoolPath === undefined
                ? {}
                : { spool_path: error.spoolPath }),
            })
          : Effect.void,
      ),
    ),
  );

  yield* Effect.forkScoped(
    Effect.forever(
      Effect.gen(function* () {
        const message = yield* PubSub.take(subscription);
        switch (message.kind) {
          case "edge.transcript.append":
            yield* pool.dispatch(
              handleOutcome(uplink.submit(message.write), (result) =>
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
              ),
              publishQuietly({
                kind: "edge.transcript.append.result",
                request_id: message.request_id,
                ...uplinkBusy,
              }),
            );
            break;
          case "edge.transcript.replay.wait":
            yield* pool.dispatch(
              handleOutcome(
                uplink.waitForReplay(message.conversation_id),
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
              ),
              publishQuietly({
                kind: "edge.transcript.replay.wait.result",
                request_id: message.request_id,
                ...uplinkBusy,
              }),
            );
            break;
        }
      }),
      { disableYield: true },
    ),
    { startImmediately: true },
  );
});

import {
  SupervisorBus,
  makeHandlerPool,
  type BusMessage,
  type HandlerLimits,
  type TranscriptUplinkBusError,
} from "@codecast/edge-supervisor/effect";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import type { TranscriptUplinkBridge } from "./types";
import { isStartupReadFailure } from "./write";

function mapBridgeFailure(error: unknown): TranscriptUplinkBusError {
  if (isStartupReadFailure(error)) {
    return {
      ok: false,
      retryable: false,
      message: error.message,
      ...(error.spoolPath ? { spool_path: error.spoolPath } : {}),
      startup_read_failure: true,
    };
  }
  const fields = error as {
    retryable?: unknown;
    retryAfterMs?: unknown;
    fallbackAllowed?: unknown;
    credentialRejected?: unknown;
    spoolPath?: unknown;
  } | null;
  return {
    ok: false,
    retryable:
      typeof fields?.retryable === "boolean" ? fields.retryable : false,
    message: error instanceof Error ? error.message : String(error),
    ...(typeof fields?.retryAfterMs === "number"
      ? { retry_after_ms: fields.retryAfterMs }
      : {}),
    ...(typeof fields?.fallbackAllowed === "boolean"
      ? { fallback_allowed: fields.fallbackAllowed }
      : {}),
    ...(typeof fields?.credentialRejected === "boolean"
      ? { credential_rejected: fields.credentialRejected }
      : {}),
    ...(typeof fields?.spoolPath === "string"
      ? { spool_path: fields.spoolPath }
      : {}),
  };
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

      let startupFailure: TranscriptUplinkBusError | undefined;

      if (uplink.close) {
        const close = uplink.close;
        yield* Effect.addFinalizer(() =>
          Effect.tryPromise({
            try: () => close(),
            catch: () => undefined,
          }).pipe(Effect.catch(() => Effect.void)),
        );
      }

      const startGate = uplink.start
        ? Effect.tryPromise({
            try: () => uplink.start!(),
            catch: mapBridgeFailure,
          }).pipe(
            Effect.tapError((mapped) =>
              Effect.sync(() => {
                startupFailure = mapped;
              }).pipe(
                Effect.flatMap(() =>
                  mapped.startup_read_failure
                    ? publishQuietly({
                        kind: "edge.transcript.uplink.detach",
                        message: mapped.message,
                        ...(mapped.spool_path
                          ? { spool_path: mapped.spool_path }
                          : {}),
                      })
                    : Effect.void,
                ),
              ),
            ),
          )
        : Effect.void;

      if (uplink.start) {
        yield* Effect.forkScoped(
          startGate.pipe(Effect.catch(() => Effect.void)),
        );
      }

      const serve = <T>(
        run: (signal: AbortSignal) => Promise<T>,
        reply: (
          result:
            | { readonly ok: true; readonly value: T }
            | TranscriptUplinkBusError,
        ) => BusMessage,
        busy: BusMessage,
      ) =>
        pool.dispatch(
          Effect.suspend(() =>
            startupFailure
              ? Effect.fail(startupFailure)
              : Effect.tryPromise({
                  try: run,
                  catch: mapBridgeFailure,
                }),
          ).pipe(
            Effect.result,
            Effect.flatMap((outcome) => {
              if (outcome._tag === "Success") {
                return publishQuietly(
                  reply({ ok: true, value: outcome.success }),
                );
              }
              return publishQuietly(reply(outcome.failure));
            }),
          ),
          publishQuietly(busy),
        );

      yield* Effect.forkScoped(
        Effect.forever(
          Effect.gen(function* () {
            const message = yield* PubSub.take(subscription);
            switch (message.kind) {
              case "edge.transcript.append":
                yield* serve(
                  (signal) => uplink.submit(message.write, signal),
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
                yield* serve(
                  (signal) =>
                    uplink.waitForReplay(message.conversation_id, signal),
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

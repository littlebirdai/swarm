import { randomUUID } from "node:crypto";
import type { TranscriptAppendWrite } from "@codecast/edge-contract";
import {
  SupervisorBus,
  type BusMessage,
  type BusMessageOf,
  type TranscriptUplinkFailure,
} from "@codecast/edge-supervisor/effect";
import * as Context from "effect/Context";
import { TaggedError } from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import type { TranscriptSubmission, TranscriptUplinkClientLike } from "./types";

export const UPLINK_REQUEST_TIMEOUT_MS = 5 * 60_000;

export class TranscriptUplinkBridgeError extends TaggedError(
  "TranscriptUplinkBridgeError",
)<{
  readonly message: string;
  readonly startupReadFailure: boolean;
  readonly spoolPath?: string;
}> {}

function failureOf(error: unknown): TranscriptUplinkFailure {
  const message = error instanceof Error ? error.message : String(error);
  const details = error as {
    startupReadFailure?: unknown;
    spoolPath?: unknown;
  };
  return {
    ok: false,
    message,
    ...(details?.startupReadFailure === true
      ? { startup_read_failure: true }
      : {}),
    ...(typeof details?.spoolPath === "string"
      ? { spool_path: details.spoolPath }
      : {}),
  };
}

function bridgeError(failure: TranscriptUplinkFailure) {
  return new TranscriptUplinkBridgeError({
    message: failure.message,
    startupReadFailure: failure.startup_read_failure === true,
    ...(failure.spool_path ? { spoolPath: failure.spool_path } : {}),
  });
}

export class TranscriptUplinkBridge extends Context.Service<
  TranscriptUplinkBridge,
  {
    attach(client: TranscriptUplinkClientLike): Effect.Effect<void>;
    fail(error: unknown): Effect.Effect<void>;
    submit(
      write: TranscriptAppendWrite,
    ): Effect.Effect<TranscriptSubmission, TranscriptUplinkBridgeError>;
    waitForReplay(
      conversationId: string,
    ): Effect.Effect<void, TranscriptUplinkBridgeError>;
  }
>()("@codecast/transcript-ingest/TranscriptUplinkBridge") {
  static readonly layer = Layer.effect(
    TranscriptUplinkBridge,
    Effect.gen(function* () {
      const bus = yield* SupervisorBus;
      const subscription = yield* bus.subscribe([
        "ingest.uplink.submit",
        "ingest.uplink.replay",
      ]);
      const scope = yield* Effect.scope;
      const client = yield* Deferred.make<
        TranscriptUplinkClientLike,
        TranscriptUplinkFailure
      >();

      const reply = (message: BusMessage) =>
        bus.publish(message).pipe(Effect.catch(() => Effect.void));

      const serve = <T>(
        call: (uplink: TranscriptUplinkClientLike) => Promise<T>,
        answer: (
          outcome: { ok: true; value: T } | TranscriptUplinkFailure,
        ) => BusMessage,
      ) =>
        Deferred.await(client).pipe(
          Effect.flatMap((uplink) =>
            Effect.tryPromise({
              try: () => call(uplink),
              catch: failureOf,
            }),
          ),
          Effect.match({
            onFailure: (failure) => answer(failure),
            onSuccess: (value) => answer({ ok: true, value }),
          }),
          Effect.flatMap(reply),
        );

      const dispatch = (message: BusMessage) => {
        switch (message.kind) {
          case "ingest.uplink.submit":
            return serve(
              (uplink) => uplink.submit(message.write),
              (outcome) =>
                outcome.ok
                  ? {
                      kind: "ingest.uplink.submit.result",
                      request_id: message.request_id,
                      ok: true,
                      submission: outcome.value,
                    }
                  : {
                      kind: "ingest.uplink.submit.result",
                      request_id: message.request_id,
                      ...outcome,
                    },
            );
          case "ingest.uplink.replay":
            return serve(
              (uplink) => uplink.waitForReplay(message.conversation_id),
              (outcome) =>
                outcome.ok
                  ? {
                      kind: "ingest.uplink.replay.result",
                      request_id: message.request_id,
                      ok: true,
                    }
                  : {
                      kind: "ingest.uplink.replay.result",
                      request_id: message.request_id,
                      ...outcome,
                    },
            );
          default:
            return undefined;
        }
      };

      yield* Effect.forkScoped(
        Effect.forever(
          Effect.gen(function* () {
            const message = yield* PubSub.take(subscription);
            const handler = dispatch(message);
            if (handler) yield* Effect.forkIn(handler, scope);
          }),
        ),
        { startImmediately: true },
      );

      const outcomeOf = <R extends BusMessage & { ok: boolean }>(
        response: R,
      ): Effect.Effect<
        Extract<R, { ok: true }>,
        TranscriptUplinkBridgeError
      > =>
        response.ok
          ? Effect.succeed(response as Extract<R, { ok: true }>)
          : Effect.fail(bridgeError(response as TranscriptUplinkFailure));

      const busFailure = (error: { readonly _tag: string }) =>
        new TranscriptUplinkBridgeError({
          message: `Transcript uplink bus request failed (${error._tag})`,
          startupReadFailure: false,
        });

      const submit = Effect.fn("TranscriptUplinkBridge.submit")(function* (
        write: TranscriptAppendWrite,
      ) {
        const response = yield* bus
          .request(
            {
              kind: "ingest.uplink.submit",
              request_id: randomUUID(),
              write,
            },
            "ingest.uplink.submit.result",
            () => true,
            UPLINK_REQUEST_TIMEOUT_MS,
          )
          .pipe(Effect.mapError(busFailure));
        const applied = yield* outcomeOf(
          response as BusMessageOf<"ingest.uplink.submit.result">,
        );
        return applied.submission as TranscriptSubmission;
      });

      const waitForReplay = Effect.fn("TranscriptUplinkBridge.waitForReplay")(
        function* (conversationId: string) {
          const response = yield* bus
            .request(
              {
                kind: "ingest.uplink.replay",
                request_id: randomUUID(),
                conversation_id: conversationId,
              },
              "ingest.uplink.replay.result",
              () => true,
              UPLINK_REQUEST_TIMEOUT_MS,
            )
            .pipe(Effect.mapError(busFailure));
          yield* outcomeOf(
            response as BusMessageOf<"ingest.uplink.replay.result">,
          );
        },
      );

      return TranscriptUplinkBridge.of({
        attach: (uplink) => Effect.asVoid(Deferred.succeed(client, uplink)),
        fail: (error) => Effect.asVoid(Deferred.fail(client, failureOf(error))),
        submit,
        waitForReplay,
      });
    }),
  );
}

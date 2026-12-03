import { expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import { withLive } from "effect/testing/TestClock";
import type { EdgeJson } from "@codecast/edge-contract";
import {
  BusValidationError,
  SupervisorBus,
  type BusMessage,
} from "../src/effect";

const submit = (index: number, messages: Record<string, EdgeJson>[] = []) =>
  ({
    kind: "ingest.uplink.submit",
    request_id: `submit-${index}`,
    write: { conversation_id: "conversation-1", messages },
  }) as const;

const wake = {
  kind: "delivery.wake",
  session: "session-1",
  run: 1,
  fencing_token: "lease-1",
} as const;

const live = <A, E>(effect: Effect.Effect<A, E>, what: string) =>
  withLive(
    effect.pipe(
      Effect.timeoutOrElse({
        duration: 2_000,
        orElse: () => Effect.die(new Error(`timed out waiting for ${what}`)),
      }),
    ),
  );

it.effect(
  "a stalled transcript subscriber does not hold up delivery wakes or requests",
  () =>
    Effect.gen(function* () {
      const bus = yield* SupervisorBus;
      yield* bus.subscribe(["ingest.uplink.submit"]);
      const delivery = yield* bus.subscribe(["delivery.wake"]);
      const edge = yield* bus.subscribe(["edge.permits.next"]);
      for (let index = 0; index < 1_024; index++)
        yield* bus.publish(submit(index));
      const blocked = yield* Effect.forkChild(bus.publish(submit(1_024)), {
        startImmediately: true,
      });
      yield* Effect.yieldNow;
      expect(blocked.pollUnsafe()).toBeUndefined();

      yield* live(bus.publish(wake), "the wake publish");
      expect(yield* live(PubSub.take(delivery), "the wake")).toEqual(wake);

      yield* Effect.forkChild(
        PubSub.take(edge).pipe(
          Effect.flatMap((message) =>
            message.kind === "edge.permits.next"
              ? bus.publish({
                  kind: "edge.permits.next.result",
                  request_id: message.request_id,
                  session: message.session,
                  ok: true,
                  response: { v: 1, status: "empty" },
                })
              : Effect.void,
          ),
        ),
        { startImmediately: true },
      );
      const reply = yield* live(
        bus.request(
          {
            kind: "edge.permits.next",
            request_id: "permits-1",
            session: "session-1",
            request: {
              v: 1,
              session: "session-1",
              run: 1,
              fencing_token: "lease-1",
            },
          },
          "edge.permits.next.result",
          (response) => response.request_id === "permits-1",
        ),
        "the permits reply",
      );
      expect(reply).toMatchObject({ ok: true, request_id: "permits-1" });
      expect(blocked.pollUnsafe()).toBeUndefined();
      yield* Fiber.interrupt(blocked);
    }).pipe(Effect.provide(SupervisorBus.layer)),
);

it.effect("a subscriber for some kinds never sees other kinds", () =>
  Effect.gen(function* () {
    const bus = yield* SupervisorBus;
    const everything = yield* bus.subscribe();
    const ingest = yield* bus.subscribe([
      "ingest.uplink.submit",
      "ingest.uplink.submit",
    ]);
    yield* bus.publish(wake);
    yield* bus.publish(submit(1));
    const seen: BusMessage[] = [
      yield* PubSub.take(everything),
      yield* PubSub.take(everything),
    ];
    expect(seen.map((message) => message.kind)).toEqual([
      "delivery.wake",
      "ingest.uplink.submit",
    ]);
    expect(yield* PubSub.takeAll(ingest)).toEqual([submit(1)]);
  }).pipe(Effect.provide(SupervisorBus.layer)),
);

it.effect(
  "large transcript batches pass through by reference and stay checked",
  () =>
    Effect.gen(function* () {
      const bus = yield* SupervisorBus;
      const ingest = yield* bus.subscribe(["ingest.uplink.submit"]);
      const messages: Record<string, EdgeJson>[] = Array.from(
        { length: 20_000 },
        (_, index) => ({
          uuid: `message-${index}`,
          role: "assistant",
          content: [{ type: "text", text: "x".repeat(32) }],
        }),
      );
      for (let batch = 0; batch < 50; batch++)
        yield* bus.publish(submit(batch, messages));
      const received = yield* PubSub.takeAll(ingest);
      expect(received).toHaveLength(50);
      for (const message of received) {
        if (message.kind !== "ingest.uplink.submit")
          throw new Error("unexpected kind");
        expect(message.write.messages).toBe(messages);
      }

      const malformed = yield* Effect.flip(
        bus.publish({
          kind: "ingest.uplink.submit",
          request_id: "bad",
          write: {
            conversation_id: "conversation-1",
            messages: [{ uuid: "ok" }, ["not a record"]] as never,
          },
        }),
      );
      expect(malformed).toBeInstanceOf(BusValidationError);
      expect(malformed.kind).toBe("ingest.uplink.submit");
    }).pipe(Effect.provide(SupervisorBus.layer)),
);

const permits = (requestId: string) =>
  ({
    kind: "edge.permits.next",
    request_id: requestId,
    session: "session-1",
    request: {
      v: 1,
      session: "session-1",
      run: 1,
      fencing_token: "lease-1",
    },
  }) as const;

it.effect(
  "a subscriber that closes mid-fan-out does not stop delivery to its siblings",
  () =>
    Effect.gen(function* () {
      const bus = yield* SupervisorBus;
      const slow = yield* bus.subscribe(["edge.permits.next"]);
      const closing = yield* Scope.make();
      yield* bus.subscribe(["edge.permits.next"]).pipe(Scope.provide(closing));
      const sibling = yield* bus.subscribe(["edge.permits.next"]);
      for (let index = 0; index < 1_024; index++)
        yield* bus.publish(permits(`fill-${index}`));
      expect(yield* PubSub.takeAll(sibling)).toHaveLength(1_024);

      yield* Effect.forkChild(
        PubSub.take(sibling).pipe(
          Effect.flatMap((message) =>
            message.kind === "edge.permits.next"
              ? bus.publish({
                  kind: "edge.permits.next.result",
                  request_id: message.request_id,
                  session: message.session,
                  ok: true,
                  response: { v: 1, status: "empty" },
                })
              : Effect.void,
          ),
        ),
        { startImmediately: true },
      );
      const pending = yield* Effect.forkChild(
        bus.request(
          permits("permits-1"),
          "edge.permits.next.result",
          (response) => response.request_id === "permits-1",
        ),
        { startImmediately: true },
      );
      yield* Effect.yieldNow;
      expect(pending.pollUnsafe()).toBeUndefined();

      yield* Scope.close(closing, Exit.void);
      expect(yield* PubSub.takeAll(slow)).toHaveLength(1_024);
      const reply = yield* live(Fiber.join(pending), "the permits reply");
      expect(reply).toMatchObject({ ok: true, request_id: "permits-1" });
    }).pipe(Effect.provide(SupervisorBus.layer)),
);

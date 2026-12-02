import { expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import { adjust } from "effect/testing/TestClock";
import {
  SupervisorBus,
  TranscriptUplinkBridge,
  TranscriptUplinkBridgeError,
  UPLINK_REQUEST_TIMEOUT_MS,
} from "../src/effect";
import { openSupervisorBus } from "@codecast/edge-supervisor";
import {
  openTranscriptUplinkRoute,
  type TranscriptUplinkClientLike,
} from "../src/index";

const bridgeLayer = TranscriptUplinkBridge.layer.pipe(
  Layer.provideMerge(SupervisorBus.layer),
);

const write = {
  conversation_id: "conversation",
  messages: [{ role: "assistant", message_uuid: "m1", content: "hi" }],
};

function client(
  overrides: Partial<TranscriptUplinkClientLike> = {},
): TranscriptUplinkClientLike & { writes: unknown[] } {
  const writes: unknown[] = [];
  return {
    writes,
    start: async () => {},
    close: async () => {},
    submit: async (sent) => {
      writes.push(sent);
      return { status: "applied", inserted: 1, ids: ["id-1"] };
    },
    waitForReplay: async () => {},
    ...overrides,
  };
}

it.effect("a write crosses the shared bus to the attached uplink", () =>
  Effect.gen(function* () {
    const bridge = yield* TranscriptUplinkBridge;
    const uplink = client();
    yield* bridge.attach(uplink);
    const submission = yield* bridge.submit(write);
    expect(submission).toEqual({
      status: "applied",
      inserted: 1,
      ids: ["id-1"],
    });
    expect(uplink.writes).toEqual([write]);
    yield* bridge.waitForReplay("conversation");
  }).pipe(Effect.provide(bridgeLayer)),
);

it.effect("a write waits for the uplink to attach before it is sent", () =>
  Effect.gen(function* () {
    const bridge = yield* TranscriptUplinkBridge;
    const uplink = client();
    const pending = yield* Effect.forkChild(bridge.submit(write));
    yield* Effect.yieldNow;
    expect(uplink.writes).toEqual([]);
    yield* bridge.attach(uplink);
    const submission = yield* Fiber.join(pending);
    expect(submission.status).toBe("applied");
    expect(uplink.writes).toEqual([write]);
  }).pipe(Effect.provide(bridgeLayer)),
);

it.effect(
  "a startup read failure keeps its flag and spool path across the bus",
  () =>
    Effect.gen(function* () {
      const bridge = yield* TranscriptUplinkBridge;
      const failure = Object.assign(new Error("spool unreadable"), {
        startupReadFailure: true,
        spoolPath: "/tmp/spool.json",
      });
      yield* bridge.attach(
        client({
          submit: async () => {
            throw failure;
          },
        }),
      );
      const outcome = yield* Effect.result(bridge.submit(write));
      expect(Result.isFailure(outcome)).toBe(true);
      if (Result.isFailure(outcome)) {
        expect(outcome.failure).toBeInstanceOf(TranscriptUplinkBridgeError);
        expect(outcome.failure.message).toBe("spool unreadable");
        expect(outcome.failure.startupReadFailure).toBe(true);
        expect(outcome.failure.spoolPath).toBe("/tmp/spool.json");
      }
    }).pipe(Effect.provide(bridgeLayer)),
);

it.effect("an uplink that fails to open fails every waiting write", () =>
  Effect.gen(function* () {
    const bridge = yield* TranscriptUplinkBridge;
    const pending = yield* Effect.forkChild(
      Effect.result(bridge.submit(write)),
    );
    yield* Effect.yieldNow;
    yield* bridge.fail(new Error("uplink open failed"));
    const outcome = yield* Fiber.join(pending);
    expect(Result.isFailure(outcome)).toBe(true);
    if (Result.isFailure(outcome))
      expect(outcome.failure.startupReadFailure).toBe(false);
  }).pipe(Effect.provide(bridgeLayer)),
);

it.effect("a write with no uplink times out at the request limit", () =>
  Effect.gen(function* () {
    const bridge = yield* TranscriptUplinkBridge;
    const pending = yield* Effect.forkChild(
      Effect.result(bridge.submit(write)),
    );
    yield* Effect.yieldNow;
    yield* adjust(UPLINK_REQUEST_TIMEOUT_MS - 1);
    expect(pending.pollUnsafe()).toBeUndefined();
    yield* adjust(1);
    const outcome = yield* Fiber.join(pending);
    expect(Result.isFailure(outcome)).toBe(true);
    if (Result.isFailure(outcome))
      expect(outcome.failure.message).toContain("BusTimeoutError");
  }).pipe(Effect.provide(bridgeLayer)),
);

it.effect(
  "closing a route before opening settles emits no unhandled rejection and releases the bus",
  () =>
    Effect.promise(async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);
      const bus = await openSupervisorBus();
      try {
        let resolveFirst!: (value: TranscriptUplinkClientLike) => void;
        const firstOpening = new Promise<TranscriptUplinkClientLike>(
          (resolve) => {
            resolveFirst = resolve;
          },
        );
        const first = await openTranscriptUplinkRoute(bus, firstOpening);
        await Promise.all([first.close(), first.close()]);
        resolveFirst(client());

        let rejectSecond!: (reason: unknown) => void;
        const secondOpening = new Promise<TranscriptUplinkClientLike>(
          (_resolve, reject) => {
            rejectSecond = reject;
          },
        );
        const second = await openTranscriptUplinkRoute(bus, secondOpening);
        await second.close();
        rejectSecond(new Error("late open failure"));

        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
        await bus.dispose();
      }
    }),
);

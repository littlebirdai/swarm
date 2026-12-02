import { expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { adjust, setTime } from "effect/testing/TestClock";
import {
  Machine,
  MachineLive,
  SupervisorBus,
  Watchdog,
  type LinkSettings,
} from "../src/effect";
import { openSupervisorBus, startMachine } from "../src/index";

const link: LinkSettings = {
  bearer: "test-token",
  siteUrl: "https://edge.invalid",
  hello: {
    machine: "machine",
    boot: "boot",
    versions: [1],
    capabilities: ["heartbeat"],
    providers: [],
    runtimes: [],
    capacity: {
      memory_total_bytes: 10,
      memory_available_bytes: 5,
      live_agents: 1,
    },
  },
};

function welcome(revision = 1) {
  return {
    status: 200,
    body: {
      status: "ok",
      version: 1,
      policy: {
        revision,
        heartbeat_interval_ms: 1_000,
        uplink_interval_ms: 250,
        limits: {
          max_batch_events: 100,
          max_batch_bytes: 1000,
          max_blob_bytes: 1000,
        },
        capabilities: ["heartbeat"],
      },
    },
  };
}

function helloArrivals() {
  let hellos = 0;
  let markSecond!: () => void;
  const second = new Promise<void>((resolve) => {
    markSecond = resolve;
  });
  return {
    arrived() {
      hellos++;
      if (hellos === 2) markSecond();
      return hellos;
    },
    second: Effect.promise(() => second),
  };
}

const heartbeat = (revision = 1) => ({
  status: 200,
  body: { v: 1, policy_revision: revision },
});

it.effect("a link defect restarts only the failed link", () =>
  Effect.gen(function* () {
    let links = 0;
    let watchdogRuns = 0;
    let watchdogSamples = 0;
    const calls: string[] = [];
    const logs: string[] = [];
    const watchdog = Layer.effect(
      Watchdog,
      Effect.sync(() => {
        watchdogRuns++;
        return Watchdog.of({
          arm: Effect.void,
          run: Effect.forever(
            Effect.sleep(100).pipe(
              Effect.tap(() => Effect.sync(() => watchdogSamples++)),
            ),
          ),
        });
      }),
    );
    yield* Effect.gen(function* () {
      const machine = yield* Machine;
      yield* machine.connect(link);
      yield* adjust(0);
      yield* adjust(1_000);
      expect(calls).toEqual(["hello", "heartbeat"]);
      expect(links).toBe(1);
      const samplesAtFailure = watchdogSamples;
      yield* adjust(29_999);
      expect(links).toBe(1);
      expect(watchdogSamples).toBeGreaterThan(samplesAtFailure);
      yield* adjust(1_001);
      expect(links).toBe(2);
      expect(calls).toEqual(["hello", "heartbeat", "hello", "heartbeat"]);
      expect(watchdogRuns).toBe(1);
      expect(logs).toEqual(["[EDGE] Restarting edge-link"]);
    }).pipe(
      Effect.provide(
        MachineLive(
          { log: (message) => logs.push(message), exit: () => {} },
          {
            watchdog,
            transport: () => {
              const generation = ++links;
              return async (operation) => {
                calls.push(operation);
                if (operation === "hello") return welcome();
                if (generation === 1) throw new Error("transport defect");
                return heartbeat();
              };
            },
          },
        ),
      ),
    );
  }),
);

it.effect("closing the machine stops the heartbeat and watchdog fibers", () =>
  Effect.gen(function* () {
    let requests = 0;
    let heartbeatsAborted = 0;
    let watchdogTicks = 0;
    let watchdogStopped = false;
    const watchdog = Layer.succeed(
      Watchdog,
      Watchdog.of({
        arm: Effect.void,
        run: Effect.forever(
          Effect.sleep(100).pipe(
            Effect.tap(() => Effect.sync(() => watchdogTicks++)),
          ),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              watchdogStopped = true;
            }),
          ),
        ),
      }),
    );
    yield* Effect.gen(function* () {
      const machine = yield* Machine;
      yield* machine.connect(link);
      yield* adjust(0);
      yield* adjust(1_000);
      expect(requests).toBe(1);
      expect(heartbeatsAborted).toBe(0);
      expect(watchdogTicks).toBeGreaterThan(0);
    }).pipe(
      Effect.provide(
        MachineLive(
          { log: () => {}, exit: () => {} },
          {
            watchdog,
            transport: () => async (operation, _, signal) => {
              if (operation === "hello") return welcome();
              requests++;
              return new Promise((_, reject) => {
                signal.addEventListener(
                  "abort",
                  () => {
                    heartbeatsAborted++;
                    reject(signal.reason);
                  },
                  { once: true },
                );
              });
            },
          },
        ),
      ),
    );
    expect(heartbeatsAborted).toBe(1);
    expect(watchdogStopped).toBe(true);
    const stoppedAt = watchdogTicks;
    yield* adjust(60_000);
    expect(requests).toBe(1);
    expect(watchdogTicks).toBe(stoppedAt);
  }),
);

it.effect(
  "a policy revision and a new credential each negotiate a new link",
  () =>
    Effect.gen(function* () {
      const transports: string[] = [];
      const calls: string[] = [];
      const hellos = helloArrivals();
      let policy = 1;
      yield* Effect.gen(function* () {
        const machine = yield* Machine;
        yield* machine.connect(link);
        yield* adjust(0);
        yield* adjust(100);
        yield* machine.connect({ ...link });
        yield* adjust(100);
        expect(transports).toEqual(["test-token"]);
        policy = 2;
        yield* adjust(800);
        yield* hellos.second;
        expect(calls).toEqual(["hello", "heartbeat", "hello"]);
        expect(transports).toEqual(["test-token", "test-token"]);
        yield* machine.connect({ ...link, bearer: "new-token" });
        yield* adjust(0);
        yield* adjust(1_000);
        expect(transports).toEqual(["test-token", "test-token", "new-token"]);
        expect(calls).toEqual([
          "hello",
          "heartbeat",
          "hello",
          "hello",
          "heartbeat",
        ]);
      }).pipe(
        Effect.provide(
          MachineLive(
            { log: () => {}, exit: () => {} },
            {
              transport: ({ bearer }) => {
                transports.push(bearer);
                return async (operation) => {
                  calls.push(operation);
                  if (operation === "hello") hellos.arrived();
                  return operation === "hello"
                    ? welcome(policy)
                    : heartbeat(policy);
                };
              },
            },
          ),
        ),
      );
    }),
);

it.effect(
  "MachineLive runs HeartbeatFlush on a scoped fiber and stops it on close",
  () =>
    Effect.gen(function* () {
      const sessions = new Set<string>();
      const batches: Array<ReadonlyArray<{ session_id: string }>> = [];
      yield* Effect.gen(function* () {
        const machine = yield* Machine;
        yield* machine.ensureSessionHeartbeat("session-a");
        yield* adjust(30_000);
        expect(batches).toEqual([[{ session_id: "session-a" }]]);
      }).pipe(
        Effect.provide(
          MachineLive({
            log: () => {},
            exit: () => {},
            heartbeatFlush: {
              log: () => {},
              isReady: () => true,
              sessions,
              currentSessions: () => [...sessions],
              agentStatus: () => undefined,
              isParked: () => false,
              hasPane: () => true,
              isProcessAlive: () => true,
              isOwnedOrSuperseded: () => false,
              sendBatch: async (payload) => {
                batches.push(payload);
              },
            },
          }),
        ),
      );
      expect(sessions.has("session-a")).toBe(true);
      yield* adjust(60_000);
      expect(batches).toHaveLength(1);
    }),
);

it.effect(
  "startMachine serializes membership operations across a rejected op followed by a succeeding op",
  () =>
    Effect.promise(async () => {
      const sessions = new Set<string>();
      const order: string[] = [];
      const bus = await openSupervisorBus();
      const supervisor = await startMachine({
        bus,
        log: () => {},
        exit: () => {},
        heartbeatFlush: {
          log: () => {},
          isReady: () => true,
          sessions,
          currentSessions: () => [...sessions],
          agentStatus: () => undefined,
          isParked: () => false,
          hasPane: () => true,
          isProcessAlive: () => true,
          isOwnedOrSuperseded: (id) => {
            order.push(id);
            if (id === "bad-session") {
              throw new Error("membership failed");
            }
            return false;
          },
          sendBatch: async () => {},
        },
      });
      try {
        const first = supervisor.ensureSessionHeartbeat("bad-session");
        const second = supervisor.ensureSessionHeartbeat("good-session");
        order.push("queued");

        await expect(first).rejects.toThrow("membership failed");
        await expect(second).resolves.toBeUndefined();
        expect(order).toEqual(["queued", "bad-session", "good-session"]);
        expect(sessions.has("good-session")).toBe(true);
        expect(sessions.has("bad-session")).toBe(false);
      } finally {
        await supervisor.close();
        await bus.dispose();
      }
    }),
);

it.effect(
  "MachineLive bridges edge.permits.next and retry_after_ms over SupervisorBus",
  () =>
    Effect.gen(function* () {
      let markHello!: () => void;
      const helloCalled = new Promise<void>((resolve) => {
        markHello = resolve;
      });
      yield* Effect.gen(function* () {
        const machine = yield* Machine;
        const bus = yield* SupervisorBus;
        yield* machine.connect(link);
        yield* adjust(0);
        yield* Effect.promise(() => helloCalled);
        yield* adjust(0);
        const rateLimitedFiber = yield* Effect.forkChild(
          bus.request(
            {
              kind: "edge.permits.next",
              request_id: "req-1",
              request: {
                v: 1,
                session: "s-rate-limited",
                run: 1,
                fencing_token: "fence-1",
              },
            },
            "edge.permits.next.result",
            (reply) => reply.request_id === "req-1",
          ),
          { startImmediately: true },
        );
        for (let i = 0; i < 6; i++) {
          yield* Effect.promise(() => Promise.resolve());
          yield* adjust(1_000);
        }
        const rateLimited = yield* Fiber.join(rateLimitedFiber);
        expect(rateLimited).toEqual({
          kind: "edge.permits.next.result",
          request_id: "req-1",
          ok: false,
          retryable: true,
          code: "http_429",
          retry_after_ms: 1_000,
        });

        const empty = yield* bus.request(
          {
            kind: "edge.permits.next",
            request_id: "req-2",
            request: {
              v: 1,
              session: "s-empty",
              run: 1,
              fencing_token: "fence-1",
            },
          },
          "edge.permits.next.result",
          (reply) => reply.request_id === "req-2",
        );
        expect(empty).toEqual({
          kind: "edge.permits.next.result",
          request_id: "req-2",
          ok: true,
          response: { v: 1, status: "empty" },
        });
      }).pipe(
        Effect.provide(
          MachineLive(
            { log: () => {}, exit: () => {} },
            {
              transport: () => async (operation, body) => {
                if (operation === "hello") {
                  markHello();
                  return welcome();
                }
                if (operation === "heartbeat") {
                  return heartbeat();
                }
                if (operation === "permits.next") {
                  if (
                    typeof body === "object" &&
                    body !== null &&
                    "session" in body &&
                    body.session === "s-rate-limited"
                  ) {
                    return {
                      status: 429,
                      retryAfterHeader: "1",
                      body: { error: "rate_limited" },
                    };
                  }
                  return { status: 200, body: { v: 1, status: "empty" } };
                }
                return { status: 200, body: { v: 1 } };
              },
            },
          ),
        ),
      );
    }),
);

it.effect(
  "a parking budget follows the current hello and expires without a confirmed heartbeat",
  () =>
    Effect.gen(function* () {
      let heartbeats = 0;
      const parked = {
        status: 200,
        body: {
          ...welcome().body,
          policy: {
            ...welcome().body.policy,
            parking: { agent_rss_budget_bytes: 512 },
          },
        },
      };
      yield* Effect.gen(function* () {
        const machine = yield* Machine;
        expect(yield* machine.memoryParkingBudget()).toBeUndefined();
        yield* machine.connect(link);
        yield* adjust(0);
        expect(yield* machine.memoryParkingBudget()).toBe(512);
        yield* adjust(1_000);
        expect(heartbeats).toBe(1);
        yield* adjust(1_999);
        expect(heartbeats).toBe(2);
        expect(yield* machine.memoryParkingBudget()).toBe(512);
        yield* adjust(1);
        expect(yield* machine.memoryParkingBudget()).toBeUndefined();
      }).pipe(
        Effect.provide(
          MachineLive(
            { log: () => {}, exit: () => {} },
            {
              transport: () => async (operation) => {
                if (operation === "hello") return parked;
                heartbeats++;
                if (heartbeats === 1) return heartbeat();
                return new Promise<never>(() => {});
              },
            },
          ),
        ),
      );
    }),
);

it.effect(
  "a policy revision change clears the parking budget before the next hello answers",
  () =>
    Effect.gen(function* () {
      const hellos = helloArrivals();
      yield* Effect.gen(function* () {
        const machine = yield* Machine;
        yield* machine.connect(link);
        yield* adjust(0);
        expect(yield* machine.memoryParkingBudget()).toBe(512);
        yield* adjust(1_000);
        yield* hellos.second;
        expect(yield* machine.memoryParkingBudget()).toBeUndefined();
      }).pipe(
        Effect.provide(
          MachineLive(
            { log: () => {}, exit: () => {} },
            {
              transport: () => async (operation) => {
                if (operation !== "hello") return heartbeat(2);
                if (hellos.arrived() > 1) return new Promise<never>(() => {});
                const body = welcome().body;
                return {
                  status: 200,
                  body: {
                    ...body,
                    policy: {
                      ...body.policy,
                      parking: { agent_rss_budget_bytes: 512 },
                    },
                  },
                };
              },
            },
          ),
        ),
      );
    }),
);

function parkedWelcome(heartbeatIntervalMs: number, version = 1) {
  const body = welcome().body;
  return {
    status: 200,
    body: {
      ...body,
      version,
      policy: {
        ...body.policy,
        heartbeat_interval_ms: heartbeatIntervalMs,
        parking: { agent_rss_budget_bytes: 512 },
      },
    },
  };
}

it.effect(
  "a backward wall clock step does not keep a stale parking budget valid",
  () =>
    Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const machine = yield* Machine;
        yield* machine.connect(link);
        yield* adjust(0);
        expect(yield* machine.memoryParkingBudget()).toBe(512);
        yield* adjust(1_000);
        yield* setTime(0);
        yield* adjust(1_500);
        expect(yield* machine.memoryParkingBudget()).toBeUndefined();
      }).pipe(
        Effect.provide(
          MachineLive(
            { log: () => {}, exit: () => {} },
            {
              transport: () => async (operation) =>
                operation === "hello"
                  ? parkedWelcome(1_000)
                  : new Promise<never>(() => {}),
            },
          ),
        ),
      );
    }),
);

it.effect(
  "a version rejected hello on a link restart clears the parking budget",
  () =>
    Effect.gen(function* () {
      let hellos = 0;
      yield* Effect.gen(function* () {
        const machine = yield* Machine;
        yield* machine.connect(link);
        yield* adjust(0);
        expect(yield* machine.memoryParkingBudget()).toBe(512);
        yield* adjust(60_000);
        yield* adjust(30_000);
        expect(hellos).toBe(2);
        expect(yield* machine.memoryParkingBudget()).toBeUndefined();
      }).pipe(
        Effect.provide(
          MachineLive(
            { log: () => {}, exit: () => {} },
            {
              transport: () => async (operation) => {
                if (operation !== "hello")
                  return { status: 400, body: { error: "bad" } };
                hellos++;
                return parkedWelcome(60_000, hellos === 1 ? 1 : 2);
              },
            },
          ),
        ),
      );
    }),
);

it.effect(
  "an edge link that fails past its restart limit exits the machine service",
  () =>
    Effect.gen(function* () {
      let hellos = 0;
      const exits: string[] = [];
      const logs: string[] = [];
      yield* Effect.gen(function* () {
        const machine = yield* Machine;
        yield* machine.connect(link);
        yield* adjust(0);
        yield* adjust(150_000);
        expect(hellos).toBe(6);
        expect(exits).toEqual(["edge-link failed 6 times within 600000ms"]);
        yield* adjust(600_000);
        expect(hellos).toBe(6);
        expect(exits).toHaveLength(1);
        expect(
          logs.filter((line) => line === "[EDGE] Restarting edge-link"),
        ).toHaveLength(5);
      }).pipe(
        Effect.provide(
          MachineLive(
            {
              log: (message) => logs.push(message),
              exit: (reason) => exits.push(reason),
            },
            {
              transport: () => async () => {
                hellos++;
                throw new Error("transport defect");
              },
            },
          ),
        ),
      );
    }),
);

it.effect(
  "the configured hold limit exits the machine service only after the watchdog is armed",
  () =>
    Effect.gen(function* () {
      const exits: string[] = [];
      const gaps = { heldMs: 0 };
      const testMillis = Effect.map(
        Clock.monotonicTimeNanos,
        (ns) => Number(ns) / 1e6 + gaps.heldMs,
      );
      yield* Effect.gen(function* () {
        const machine = yield* Machine;
        gaps.heldMs = 5_000;
        yield* adjust(100);
        yield* adjust(100);
        expect(exits).toEqual([]);
        yield* machine.armWatchdog();
        yield* adjust(100);
        gaps.heldMs += 1_000;
        yield* adjust(100);
        expect(exits).toEqual([]);
        gaps.heldMs += 1_001;
        yield* adjust(100);
        expect(exits).toEqual([
          "the main loop was held for 1001ms, past the 1000ms limit",
        ]);
        gaps.heldMs += 60_000;
        yield* adjust(60_000);
        expect(exits).toHaveLength(1);
      }).pipe(
        Effect.provide(
          MachineLive(
            {
              log: () => {},
              exit: (reason) => exits.push(reason),
              limits: { mainLoopHoldMs: 1_000 },
            },
            {
              watchdogClocks: {
                wallMillis: testMillis,
                awakeMillis: testMillis,
              },
            },
          ),
        ),
      );
    }),
);

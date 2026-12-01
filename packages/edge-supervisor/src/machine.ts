import {
  createHttpEdgeTransport,
  type EdgeTransport,
} from "@codecast/edge-client";
import { EdgeClient, EdgeVersionRejected } from "@codecast/edge-client/effect";
import {
  EDGE_PROTOCOL_VERSION,
  type HelloRequest,
} from "@codecast/edge-contract";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import type { MemoryBrakeSample } from "@codecast/machines/memory-brake";
import { SupervisorBus } from "./bus";
import { attachEdgeLinkToBus, type EdgeBlobFetcher } from "./edge-link-bus";
import { HeartbeatFlush, type HeartbeatFlushHost } from "./heartbeat-flush";
import {
  DEFAULT_RESTART_LIMIT,
  superviseService,
  type RestartLimit,
  type SupervisionHost,
} from "./service-supervision";
import {
  StartBrake,
  type StartHoldOutcome,
  type StartHoldRequest,
} from "./start-brake";
import {
  DEFAULT_MAIN_LOOP_HOLD_LIMIT_MS,
  Watchdog,
  type WatchdogClocks,
} from "./watchdog";

export type LinkSettings = {
  siteUrl: string;
  bearer: string;
  hello: HelloRequest;
};

export type SupervisionLimits = {
  readonly restart: RestartLimit;
  readonly mainLoopHoldMs: number;
};

export type MachineOptions = {
  log(message: string): void;
  exit(reason: string): void;
  limits?: Partial<SupervisionLimits>;
  heartbeatFlush?: HeartbeatFlushHost;
  fetchBlob?: EdgeBlobFetcher;
};

type Link = {
  snapshot: { settings: LinkSettings };
  fiber: Fiber.Fiber<void>;
};

export class Machine extends Context.Service<
  Machine,
  {
    connect(settings: LinkSettings): Effect.Effect<void>;
    ensureSessionHeartbeat(
      sessionId: string,
      source?: "transcript",
    ): Effect.Effect<void>;
    stopSessionHeartbeat(sessionId: string | undefined): Effect.Effect<void>;
    flushHeartbeats(): Effect.Effect<void>;
    memoryParkingBudget(): Effect.Effect<number | undefined>;
    armWatchdog(): Effect.Effect<void>;
    observeHostMemory(sample: MemoryBrakeSample): Effect.Effect<void>;
    holdStart(request: StartHoldRequest): Effect.Effect<StartHoldOutcome>;
  }
>()("@codecast/edge-supervisor/Machine") {}

type ParkingPolicy = {
  budget: number | undefined;
  intervalMs: number;
  confirmedAt: number;
};

type ParkingCell = { current: ParkingPolicy | undefined };

const monotonicMillis = Effect.map(
  Clock.monotonicTimeNanos,
  (nanos) => Number(nanos) / 1e6,
);

function sameLink(current: LinkSettings, next: LinkSettings) {
  return (
    current.siteUrl === next.siteUrl &&
    current.bearer === next.bearer &&
    current.hello.machine === next.hello.machine &&
    current.hello.boot === next.hello.boot
  );
}

const runLink = Effect.fn("Machine.link")(function* (
  settings: () => LinkSettings,
  parking: ParkingCell,
  fetchBlob?: EdgeBlobFetcher,
) {
  const client = yield* EdgeClient;
  const welcome = yield* client.hello(settings().hello).pipe(
    Effect.catchIf(
      (error) => error instanceof EdgeVersionRejected,
      () =>
        Effect.andThen(
          Effect.sync(() => {
            parking.current = undefined;
          }),
          Effect.never,
        ),
    ),
  );
  const policy: ParkingPolicy = {
    budget: welcome.policy.parking?.agent_rss_budget_bytes,
    intervalMs: welcome.policy.heartbeat_interval_ms,
    confirmedAt: yield* monotonicMillis,
  };
  parking.current = policy;
  yield* attachEdgeLinkToBus(fetchBlob);
  const heartbeat = Effect.fn("Machine.heartbeat")(function* () {
    for (;;) {
      yield* Effect.sleep(welcome.policy.heartbeat_interval_ms);
      const { machine, boot, capacity } = settings().hello;
      const response = yield* client.heartbeat({
        v: EDGE_PROTOCOL_VERSION,
        machine,
        boot,
        capacity,
      });
      if (response.policy_revision !== welcome.policy.revision) {
        if (parking.current === policy) parking.current = undefined;
        return;
      }
      policy.confirmedAt = yield* monotonicMillis;
    }
  });
  const fiber = yield* Effect.forkScoped(heartbeat());
  yield* Fiber.join(fiber);
});

export function MachineLive(
  options: MachineOptions,
  dependencies: {
    transport?: (settings: LinkSettings) => EdgeTransport;
    watchdog?: Layer.Layer<Watchdog>;
    watchdogClocks?: WatchdogClocks;
    heartbeatFlush?: Layer.Layer<HeartbeatFlush>;
    bus?: Layer.Layer<SupervisorBus>;
    startBrake?: Layer.Layer<StartBrake>;
  } = {},
) {
  const transport =
    dependencies.transport ??
    ((settings: LinkSettings) =>
      createHttpEdgeTransport(new URL("/edge/v1/", settings.siteUrl), {
        Authorization: `Bearer ${settings.bearer}`,
      }));
  const restartLimit = options.limits?.restart ?? DEFAULT_RESTART_LIMIT;
  let exited = false;
  const host: SupervisionHost = {
    log: options.log,
    exit: (reason) => {
      if (exited) return;
      exited = true;
      options.exit(reason);
    },
  };
  const watchdogLayer =
    dependencies.watchdog ??
    Watchdog.layer({
      holdLimitMs:
        options.limits?.mainLoopHoldMs ?? DEFAULT_MAIN_LOOP_HOLD_LIMIT_MS,
      exit: host.exit,
      clocks: dependencies.watchdogClocks,
    });
  const busLayer = dependencies.bus ?? SupervisorBus.layer;
  const startBrakeLayer = dependencies.startBrake ?? StartBrake.layer();
  const heartbeatFlushLayer =
    dependencies.heartbeatFlush ??
    (options.heartbeatFlush
      ? HeartbeatFlush.layer(options.heartbeatFlush)
      : HeartbeatFlush.noop);
  return Layer.effect(
    Machine,
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const heartbeatFlush = yield* HeartbeatFlush;
      const bus = yield* SupervisorBus;
      const watchdog = yield* Watchdog;
      const startBrake = yield* StartBrake;
      const connectionLock = yield* Semaphore.make(1);
      const parking: ParkingCell = { current: undefined };
      let link: Link | undefined;
      yield* Effect.forkIn(
        superviseService("watchdog", watchdog.run, {
          host,
          limit: restartLimit,
          backoffMs: 1_000,
        }),
        scope,
        { startImmediately: true },
      );
      const connect = Effect.fn("Machine.connect")(function* (
        settings: LinkSettings,
      ) {
        if (link && sameLink(link.snapshot.settings, settings)) {
          link.snapshot.settings = settings;
          return;
        }
        if (link) yield* Fiber.interrupt(link.fiber);
        parking.current = undefined;
        const snapshot = { settings };
        const run = Effect.suspend(() =>
          Effect.scoped(
            runLink(() => snapshot.settings, parking, options.fetchBlob).pipe(
              Effect.provide(
                EdgeClient.layer({ transport: transport(snapshot.settings) }),
              ),
              Effect.provideService(SupervisorBus, bus),
            ),
          ),
        );
        const fiber = yield* Effect.forkIn(
          Effect.interruptible(
            superviseService("edge-link", Effect.forever(run), {
              host,
              limit: restartLimit,
              backoffMs: 30_000,
            }),
          ),
          scope,
        );
        link = { snapshot, fiber };
      });
      const memoryParkingBudget = Effect.fn("Machine.memoryParkingBudget")(
        function* () {
          const policy = parking.current;
          if (!policy) return undefined;
          const now = yield* monotonicMillis;
          return now - policy.confirmedAt < 2 * policy.intervalMs
            ? policy.budget
            : undefined;
        },
      );
      return Machine.of({
        connect: (settings) =>
          connectionLock.withPermit(Effect.uninterruptible(connect(settings))),
        ensureSessionHeartbeat: heartbeatFlush.ensureSession,
        stopSessionHeartbeat: heartbeatFlush.stopSession,
        flushHeartbeats: heartbeatFlush.flushNow,
        memoryParkingBudget,
        armWatchdog: () => watchdog.arm,
        observeHostMemory: startBrake.observe,
        holdStart: startBrake.hold,
      });
    }),
  ).pipe(
    Layer.provide(heartbeatFlushLayer),
    Layer.provide(watchdogLayer),
    Layer.provide(startBrakeLayer),
    Layer.provideMerge(busLayer),
  );
}

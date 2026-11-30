import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

export type RestartLimit = {
  readonly maxRestarts: number;
  readonly windowMs: number;
};

export const DEFAULT_RESTART_LIMIT: RestartLimit = {
  maxRestarts: 5,
  windowMs: 10 * 60_000,
};

export type SupervisedService = "edge-link" | "delivery" | "watchdog";

const CORE_SERVICES: ReadonlySet<SupervisedService> = new Set([
  "edge-link",
  "delivery",
]);

export type SupervisionHost = {
  log(message: string): void;
  exit(reason: string): void;
};

export function superviseService<E, R>(
  service: SupervisedService,
  task: Effect.Effect<never, E, R>,
  options: {
    readonly host: SupervisionHost;
    readonly limit: RestartLimit;
    readonly backoffMs: number;
  },
): Effect.Effect<void, never, R> {
  const { host, limit, backoffMs } = options;
  const schedule = Schedule.max([
    Schedule.spaced(backoffMs),
    Schedule.recurs(limit.maxRestarts),
  ]).pipe(Schedule.upTo({ duration: limit.windowMs }));
  return Effect.gen(function* () {
    let carried: Cause.Cause<E> | undefined;
    let failures = 0;
    let windowStart = 0;
    let replaying = false;
    const attempt = Effect.suspend(() => {
      const pending = carried;
      carried = undefined;
      replaying = pending !== undefined;
      return pending ? Effect.fail(pending) : Effect.sandbox(task);
    }).pipe(
      Effect.tapError((cause) =>
        Effect.gen(function* () {
          if (Cause.hasInterruptsOnly(cause)) return;
          if (failures === 0) windowStart = yield* Clock.currentTimeMillis;
          failures++;
          if (!replaying && failures <= limit.maxRestarts)
            host.log(`[EDGE] Restarting ${service}`);
        }),
      ),
    );
    for (;;) {
      const cause = yield* Effect.flip(
        Effect.retry(attempt, {
          schedule,
          while: (failure) => !Cause.hasInterruptsOnly(failure),
        }),
      );
      if (Cause.hasInterruptsOnly(cause)) return yield* Effect.interrupt;
      const now = yield* Clock.currentTimeMillis;
      if (now - windowStart > limit.windowMs) {
        if (failures > limit.maxRestarts)
          host.log(`[EDGE] Restarting ${service}`);
        carried = cause;
        failures = 0;
        continue;
      }
      const reason = `${service} failed ${failures} times within ${limit.windowMs}ms`;
      const core = CORE_SERVICES.has(service);
      host.log(
        `[CRITICAL] [EDGE] ${reason}; its restarts stop${core ? " and the machine service exits for the operating system to start it again" : ""}: ${Cause.pretty(cause)}`,
      );
      if (core) host.exit(reason);
      return;
    }
  });
}

import { expect, test } from "bun:test";
import {
  initialPoolSupervisor,
  initialSupervisor,
  poolPolicy,
  transitionPool,
  transitionLifecycle,
  type SupervisorEvent,
  type SupervisorState,
} from "./pool-supervisor-state.js";

const stages = [
  "unconfigured",
  "starting",
  "active",
  "cooldown",
  "recreating",
  "closing",
  "closed",
] as const;
type Stage = SupervisorState<string>["stage"];
const unchanged = stages;
const rows: Record<string, [SupervisorEvent<string>, readonly Stage[]]> = {
  configure: [
    { type: "configure" },
    [
      "starting",
      "starting",
      "starting",
      "starting",
      "starting",
      "closing",
      "starting",
    ],
  ],
  started: [
    { type: "started", epoch: 1, host: "new" },
    [
      "unconfigured",
      "active",
      "active",
      "cooldown",
      "active",
      "closing",
      "closed",
    ],
  ],
  failed: [
    { type: "failed", epoch: 1, now: 10 },
    [
      "unconfigured",
      "cooldown",
      "active",
      "cooldown",
      "cooldown",
      "closing",
      "closed",
    ],
  ],
  fault: [
    { type: "fault", epoch: 1, now: 10 },
    [
      "unconfigured",
      "cooldown",
      "cooldown",
      "cooldown",
      "cooldown",
      "closing",
      "closed",
    ],
  ],
  cooldown: [
    { type: "cooldown", epoch: 1 },
    [
      "unconfigured",
      "starting",
      "active",
      "recreating",
      "recreating",
      "closing",
      "closed",
    ],
  ],
  healthy: [{ type: "healthy", epoch: 1 }, unchanged],
  close: [
    { type: "close" },
    ["closed", "closing", "closing", "closed", "closing", "closing", "closed"],
  ],
  stopped: [
    { type: "stopped" },
    [
      "unconfigured",
      "starting",
      "active",
      "cooldown",
      "recreating",
      "closed",
      "closed",
    ],
  ],
  exit: [{ type: "exit" }, stages.map(() => "closed")],
  stale: [{ type: "started", epoch: 0, host: "old" }, unchanged],
};

for (const policy of [
  poolPolicy,
  {
    backoff: [30_000],
    startCode: "probe_start_failed",
    faultCode: "probe_restart_limit",
  },
]) {
  for (const [row, [event, expected]] of Object.entries(rows)) {
    stages.forEach((stage, column) => {
      test(`${policy.startCode} ${row} in ${stage}`, () => {
        const previous = {
          ...initialSupervisor<string>(),
          stage,
          epoch: 1,
          incarnation: 3,
          starts: new Set(
            stage === "starting" || stage === "recreating" ? [1] : [],
          ),
          stopping: stage === "closing" ? 1 : 0,
          ...(stage === "active" ? { host: "active" } : {}),
        };
        const before = structuredClone(previous);
        const result = transitionLifecycle(previous, event, policy);
        expect(previous).toEqual(before);
        expect(result.state.stage).toBe(expected[column]);
        if (row === "configure" && stage !== "closing") {
          expect(result.state.incarnation).toBe(4);
          expect(result.state.health.status).toBe("starting");
        }
        if (
          (row === "failed" || row === "fault") &&
          stage !== "cooldown" &&
          result.state.stage === "cooldown"
        ) {
          expect(result.state.health).toEqual({
            status: "degraded",
            code: stage === "active" ? policy.faultCode : policy.startCode,
            retryAt: 30_010,
          });
        }
        if (row === "stale")
          expect(result.actions).toEqual([{ type: "stop", host: "old" }]);
      });
    });
  }
}

test("close waits for both current and superseded starts to stop", () => {
  const policy = {
    backoff: [30_000],
    startCode: "start_failed",
    faultCode: "restart_limit",
  };
  let state = initialSupervisor<string>();
  for (const event of [
    { type: "configure" },
    { type: "configure" },
    { type: "close" },
  ] as const) {
    state = transitionLifecycle(state, event, policy).state;
  }
  const late = transitionLifecycle(
    state,
    { type: "started", epoch: 1, host: "late" },
    policy,
  );
  expect(late.state.stage).toBe("closing");
  state = transitionLifecycle(
    late.state,
    { type: "failed", epoch: 2, now: 0 },
    policy,
  ).state;
  expect(state.stage).toBe("closing");
  expect(
    transitionLifecycle(state, { type: "stopped" }, policy).state.stage,
  ).toBe("closed");
});

test("S8 resets the pool's 30, 60, 120 and 300 second backoff after a healthy interval", () => {
  let state = transitionPool(initialPoolSupervisor<string>(), {
    type: "configure",
  }).state;
  for (const ms of [30_000, 60_000, 120_000, 300_000, 300_000]) {
    const failed = transitionPool(state, {
      type: "failed",
      epoch: state.epoch,
      now: 100,
    });
    expect(failed.state.health.retryAt).toBe(100 + ms);
    expect(failed.actions).toEqual([
      { type: "clear" },
      { type: "timer", event: { type: "cooldown", epoch: state.epoch }, ms },
    ]);
    state = transitionPool(failed.state, {
      type: "cooldown",
      epoch: state.epoch,
    }).state;
  }
  const active = transitionPool(state, {
    type: "started",
    host: "worker",
    epoch: state.epoch,
  });
  const event = { type: "healthy", epoch: state.epoch } as const;
  expect(active.actions).toEqual([
    { type: "timer", event, ms: 600_000 },
    { type: "activate" },
  ]);
  expect(active.state.step).toBe(3);
  const healthy = transitionPool(active.state, event).state;
  expect(healthy.step).toBe(0);
  expect(
    transitionPool(healthy, { type: "fault", epoch: state.epoch, now: 100 })
      .state.health.retryAt,
  ).toBe(30_100);
});

for (const stage of stages) {
  test(`S12 and S13 in ${stage} preserve the stage and advance redaction versions`, () => {
    const snapshot = new SharedArrayBuffer(1);
    const nextSnapshot = new SharedArrayBuffer(2);
    const initial = {
      ...initialPoolSupervisor<string>(),
      stage,
      health:
        stage === "cooldown"
          ? ({
              status: "degraded",
              code: "worker_pool_restart_limit",
              retryAt: 30000,
            } as const)
          : ({ status: "ok", code: "", retryAt: 0 } as const),
    };
    const success = transitionPool(initial, {
      type: "snapshot",
      body: snapshot,
      fingerprint: "one",
    });
    expect(success).toEqual({
      state: {
        ...initial,
        redaction: {
          version: 1,
          lastGoodVersion: 1,
          snapshot,
          failed: false,
          fingerprint: "one",
        },
      },
      actions: [],
      snapshotChanged: true,
    });
    const failure = transitionPool(success.state, { type: "snapshot" });
    expect(failure).toEqual({
      state: {
        ...success.state,
        redaction: { ...success.state.redaction, version: 2, failed: true },
        health:
          stage === "active"
            ? {
                status: "degraded",
                code: "redaction_snapshot_failed",
                retryAt: 0,
              }
            : initial.health,
      },
      actions: [],
      snapshotChanged: true,
    });
    const repeated = transitionPool(failure.state, { type: "snapshot" });
    expect(repeated.state.redaction).toEqual({
      ...failure.state.redaction,
      version: 3,
    });
    const recovered = transitionPool(repeated.state, {
      type: "snapshot",
      body: nextSnapshot,
      fingerprint: "two",
    });
    expect(recovered).toEqual({
      state: {
        ...initial,
        redaction: {
          version: 4,
          lastGoodVersion: 4,
          snapshot: nextSnapshot,
          failed: false,
          fingerprint: "two",
        },
      },
      actions: [],
      snapshotChanged: true,
    });
  });
}

import { expect, test } from "bun:test";
import {
  initialSupervisor,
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
  {
    backoff: [30_000, 60_000, 120_000, 300_000],
    startCode: "worker_pool_start_failed",
    faultCode: "worker_pool_restart_limit",
    healthyMs: 600_000,
  },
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

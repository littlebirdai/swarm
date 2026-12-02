import { expect, test } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import {
  HOST_EXTENSION_EVENT_TYPES,
  HOST_EXTENSION_PHASES,
  initialHostExtension,
  transitionHostExtension,
  type HostExtensionEvent,
  type HostExtensionEventType,
  type HostExtensionPhase,
  type HostExtensionState,
  type HostGrant,
} from "../src/effect";

const GRANT: HostGrant = {
  capabilities: ["host.fs:/tmp"],
  grantedByMachineOwner: false,
  machineId: "m1",
};
const NEXT_GRANT: HostGrant = {
  capabilities: [],
  grantedByMachineOwner: false,
  machineId: "m1",
};

const EVENTS: Record<HostExtensionEventType, HostExtensionEvent> = {
  install: { type: "install", grant: GRANT },
  start: { type: "start" },
  ready: { type: "ready" },
  heartbeat_timeout: { type: "heartbeat_timeout", at: 1_000 },
  process_crashed: { type: "process_crashed", at: 1_000 },
  resource_exceeded: { type: "resource_exceeded", reason: "memory" },
  stop: { type: "stop" },
  stopped: { type: "stopped" },
  revoke: { type: "revoke" },
  uninstall: { type: "uninstall" },
  update_grants: { type: "update_grants", grant: NEXT_GRANT },
};

const I = null;
type Row = Record<HostExtensionEventType, HostExtensionPhase | null>;
const row = (overrides: Partial<Row>): Row => ({
  install: I,
  start: I,
  ready: I,
  heartbeat_timeout: I,
  process_crashed: I,
  resource_exceeded: I,
  stop: I,
  stopped: I,
  revoke: I,
  uninstall: I,
  update_grants: I,
  ...overrides,
});
const leave = { revoke: "revoked", uninstall: "uninstalled" } as const;

const TABLE: Record<HostExtensionPhase, Row> = {
  uninstalled: row({ install: "installed" }),
  installed: row({ ...leave, start: "starting", update_grants: "installed" }),
  starting: row({
    ...leave,
    ready: "running",
    heartbeat_timeout: "starting",
    process_crashed: "starting",
    resource_exceeded: "stopping",
    stop: "stopping",
    update_grants: "starting",
  }),
  running: row({
    ...leave,
    heartbeat_timeout: "degraded",
    process_crashed: "starting",
    resource_exceeded: "stopping",
    stop: "stopping",
    update_grants: "running",
  }),
  degraded: row({
    ...leave,
    ready: "running",
    heartbeat_timeout: "starting",
    process_crashed: "starting",
    resource_exceeded: "stopping",
    stop: "stopping",
    update_grants: "degraded",
  }),
  stopping: row({
    ...leave,
    process_crashed: "stopped",
    stopped: "stopped",
    update_grants: "stopping",
  }),
  stopped: row({ ...leave, start: "starting", update_grants: "stopped" }),
  revoked: row({ uninstall: "uninstalled" }),
  crashed: row({ ...leave, start: "starting", update_grants: "crashed" }),
};

test("the table names every phase and every event", () => {
  expect(Object.keys(TABLE).sort()).toEqual([...HOST_EXTENSION_PHASES].sort());
  expect(HOST_EXTENSION_PHASES.length * HOST_EXTENSION_EVENT_TYPES.length).toBe(
    99,
  );
});

for (const phase of HOST_EXTENSION_PHASES) {
  for (const type of HOST_EXTENSION_EVENT_TYPES) {
    const expected = TABLE[phase][type];
    it.effect(`${phase} + ${type} -> ${expected ?? "ignored"}`, () =>
      Effect.sync(() => {
        const state = { ...initialHostExtension(), phase, grant: GRANT };
        const next = transitionHostExtension(state, EVENTS[type]);
        if (expected === null) {
          expect(next.accepted).toBe(false);
          expect(next.state).toBe(state);
          return;
        }
        expect(next.accepted).toBe(true);
        expect(next.state.phase).toBe(expected);
        if (type === "update_grants") expect(next.state.grant).toBe(NEXT_GRANT);
        if (expected === "uninstalled")
          expect(next.state.grant).toBeUndefined();
      }),
    );
  }
}

it.effect("three crashes inside the window stop the respawn loop", () =>
  Effect.sync(() => {
    let state: HostExtensionState = {
      ...initialHostExtension(),
      phase: "running",
      grant: GRANT,
    };
    state = transitionHostExtension(state, {
      type: "process_crashed",
      at: 0,
    }).state;
    expect(state.phase).toBe("starting");
    state = transitionHostExtension(state, {
      type: "process_crashed",
      at: 10,
    }).state;
    expect(state.phase).toBe("starting");
    state = transitionHostExtension(state, {
      type: "process_crashed",
      at: 20,
    }).state;
    expect(state.phase).toBe("crashed");
    expect(state.crashTimes).toEqual([0, 10, 20]);
    expect(
      transitionHostExtension(state, { type: "process_crashed", at: 30 })
        .accepted,
    ).toBe(false);
  }),
);

it.effect("crashes outside the window do not count toward the loop", () =>
  Effect.sync(() => {
    let state: HostExtensionState = {
      ...initialHostExtension(),
      phase: "running",
      grant: GRANT,
    };
    for (const at of [0, 61_000, 122_000, 183_000])
      state = transitionHostExtension(state, {
        type: "process_crashed",
        at,
      }).state;
    expect(state.phase).toBe("starting");
    expect(state.crashTimes).toEqual([183_000]);
  }),
);

it.effect("a manual start after a crash loop resets the crash count", () =>
  Effect.sync(() => {
    const crashed = {
      ...initialHostExtension(),
      phase: "crashed" as const,
      crashTimes: [1, 2, 3],
    };
    const next = transitionHostExtension(crashed, { type: "start" }).state;
    expect(next.phase).toBe("starting");
    expect(next.crashTimes).toEqual([]);
  }),
);

it.effect(
  "a revoked extension refuses start and grant updates until uninstalled",
  () =>
    Effect.sync(() => {
      const revoked = {
        ...initialHostExtension(),
        phase: "revoked" as const,
        grant: GRANT,
      };
      expect(transitionHostExtension(revoked, { type: "start" }).accepted).toBe(
        false,
      );
      expect(
        transitionHostExtension(revoked, EVENTS.update_grants).accepted,
      ).toBe(false);
      expect(transitionHostExtension(revoked, EVENTS.install).accepted).toBe(
        false,
      );
    }),
);

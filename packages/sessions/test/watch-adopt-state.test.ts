import { expect, test } from "bun:test";
import {
  canInjectRemoteInput,
  deriveInitialWatchAdoptState,
  transitionWatchAdopt,
  type WatchAdoptEvent,
  type WatchAdoptPhase,
  type WatchAdoptState,
} from "../src/watch-adopt-state";

const target = {
  targetAgent: "claude",
  targetTransport: "sdk",
  offeredOwnedAgents: ["claude"],
  actorAuthorized: true,
};
const events = [
  { type: "request_adopt", ...target },
  { type: "daemon_claimed", adoptEpoch: 4 },
  { type: "owned_ready", adoptEpoch: 4, bindingEpoch: 4 },
  { type: "adopt_failed", adoptEpoch: 4, reason: "Agent could not start" },
  { type: "retry_adopt", ...target },
  { type: "dismiss_failure", actorAuthorized: true },
  { type: "session_closed" },
] as const satisfies readonly WatchAdoptEvent[];

const matrix = [
  [
    "observed",
    [
      "adopt_requested",
      "invalid_phase",
      "invalid_phase",
      "invalid_phase",
      "invalid_phase",
      "invalid_phase",
      "observed",
    ],
  ],
  [
    "adopt_requested",
    [
      "already_adopting",
      "adopting",
      "invalid_phase",
      "adopt_failed",
      "already_adopting",
      "invalid_phase",
      "observed",
    ],
  ],
  [
    "adopting",
    [
      "already_adopting",
      "invalid_phase",
      "owned",
      "adopt_failed",
      "already_adopting",
      "invalid_phase",
      "observed",
    ],
  ],
  [
    "owned",
    [
      "already_owned",
      "invalid_phase",
      "invalid_phase",
      "invalid_phase",
      "already_owned",
      "invalid_phase",
      "observed",
    ],
  ],
  [
    "adopt_failed",
    [
      "invalid_phase",
      "invalid_phase",
      "invalid_phase",
      "invalid_phase",
      "adopt_requested",
      "observed",
      "observed",
    ],
  ],
] as const satisfies readonly [WatchAdoptPhase, readonly string[]][];

for (const [phase, expected] of matrix) {
  for (const [index, event] of events.entries()) {
    test(`${phase} / ${event.type}`, () => {
      const state: WatchAdoptState = { phase, adoptEpoch: 4 };
      const result = transitionWatchAdopt(state, event);
      if (result.ok) {
        expect(result.state.phase).toBe(expected[index] as WatchAdoptPhase);
        expect(result.state.adoptEpoch).toBe(
          result.state.phase === "adopt_requested" ? 5 : 4,
        );
        if (result.state.phase === "adopt_failed")
          expect(result.state.failureReason).toBe("Agent could not start");
      } else {
        expect(result.error).toBe(expected[index] as typeof result.error);
        expect(result.state).toBe(state);
      }
    });
  }
}

test.each([
  ["owned", { allowed: true }],
  ["observed", { allowed: false, reason: "watch_only_no_inject" }],
  ["adopt_requested", { allowed: false, reason: "adopt_in_progress" }],
  ["adopting", { allowed: false, reason: "adopt_in_progress" }],
  ["adopt_failed", { allowed: false, reason: "adopt_failed" }],
] as const)("remote input in %s", (phase, expected) => {
  expect(canInjectRemoteInput({ phase, adoptEpoch: 1 })).toEqual(expected);
});

test("a ready owned binding and the fenced marker are both required", () => {
  expect(deriveInitialWatchAdoptState({ hasOwnedBinding: true }).phase).toBe(
    "observed",
  );
  expect(
    deriveInitialWatchAdoptState({
      hasOwnedBinding: false,
      executionProtocolState: "fenced",
      adoptRecord: { phase: "owned", adopt_epoch: 4 },
    }),
  ).toEqual({ phase: "observed", adoptEpoch: 4 });
  expect(
    deriveInitialWatchAdoptState({
      hasOwnedBinding: true,
      executionProtocolState: "fenced",
    }).phase,
  ).toBe("owned");
});

for (const phase of [
  "adopt_requested",
  "adopting",
  "owned",
  "adopt_failed",
] as const)
  test(`a closed session derives observed from ${phase}`, () => {
    expect(
      deriveInitialWatchAdoptState({
        hasOwnedBinding: true,
        executionProtocolState: "fenced",
        adoptRecord: { phase, adopt_epoch: 2 },
        closed: true,
      }),
    ).toEqual({ phase: "observed", adoptEpoch: 2 });
  });

for (const [type, phase] of [
  ["request_adopt", "observed"],
  ["retry_adopt", "adopt_failed"],
] as const) {
  test(`${type} refuses missing authority, capability or structured transport`, () => {
    const state = { phase, adoptEpoch: 4 };
    expect(
      transitionWatchAdopt(state, { type, ...target, actorAuthorized: false }),
    ).toEqual({ ok: false, state, error: "unauthorized" });
    expect(
      transitionWatchAdopt(state, { type, ...target, offeredOwnedAgents: [] }),
    ).toEqual({ ok: false, state, error: "no_owned_channel" });
    expect(
      transitionWatchAdopt(state, { type, ...target, targetTransport: "tmux" }),
    ).toEqual({ ok: false, state, error: "unsupported_transport" });
  });
}

test("all daemon callbacks refuse a stale adoption epoch", () => {
  const state: WatchAdoptState = { phase: "adopting", adoptEpoch: 5 };
  for (const event of events) {
    if ("adoptEpoch" in event)
      expect(transitionWatchAdopt(state, event)).toEqual({
        ok: false,
        state,
        error: "stale_epoch",
      });
  }
  expect(
    transitionWatchAdopt(state, {
      type: "owned_ready",
      adoptEpoch: 5,
      bindingEpoch: 4,
    }),
  ).toEqual({ ok: false, state, error: "invalid_binding_epoch" });
});

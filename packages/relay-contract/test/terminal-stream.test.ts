import { expect, test } from "bun:test";
import {
  nextTerminalStream,
  parseRelayClientFrame,
  parseRelayGrantClaims,
  parseRelayServerFrame,
  RELAY_MAX_TERMINAL_FRAME_BYTES,
  TERMINAL_MAX_INPUT_BYTES,
  TERMINAL_MAX_INPUT_WIRE_BYTES,
  TERMINAL_MAX_SCREEN_BYTES,
  TERMINAL_RUNGS,
  TERMINAL_STREAM_EVENTS,
  TERMINAL_STREAM_STATES,
  terminalAcceptsInput,
  TerminalInputLedger,
  terminalViewerPublish,
  TerminalWatchLease,
} from "../src";

const hub = { kind: "terminal", id: "pane_abc" } as const;
const screen = { text: "$ ls", cols: 80, rows: 24, cursor_x: 4, cursor_y: 0 };
const frame = {
  v: 1,
  type: "terminal_frame",
  hub,
  frame_seq: 1,
  screen,
  error: null,
} as const;
const input = {
  v: 1,
  type: "terminal_input",
  hub,
  stream_id: "stream-1",
  input_seq: 1,
  data: "6c730d",
} as const;
const stamp = { connection_id: "c-1", seq: 1, ttl_ms: 4000 } as const;

const expected = {
  idle: {
    start: "subscribing",
    relay_ready: "idle",
    relay_lost: "idle",
    frame: "idle",
    stale: "idle",
    denied: "stopped",
    close: "stopped",
  },
  subscribing: {
    start: "subscribing",
    relay_ready: "subscribing",
    relay_lost: "reconnecting",
    frame: "streaming",
    stale: "subscribing",
    denied: "stopped",
    close: "stopped",
  },
  streaming: {
    start: "streaming",
    relay_ready: "streaming",
    relay_lost: "reconnecting",
    frame: "streaming",
    stale: "reconnecting",
    denied: "stopped",
    close: "stopped",
  },
  reconnecting: {
    start: "reconnecting",
    relay_ready: "subscribing",
    relay_lost: "reconnecting",
    frame: "streaming",
    stale: "reconnecting",
    denied: "stopped",
    close: "stopped",
  },
  stopped: {
    start: "stopped",
    relay_ready: "stopped",
    relay_lost: "stopped",
    frame: "stopped",
    stale: "stopped",
    denied: "stopped",
    close: "stopped",
  },
} as const;

test("every state and event pair has one next state", () => {
  for (const state of TERMINAL_STREAM_STATES)
    for (const event of TERMINAL_STREAM_EVENTS)
      expect([state, event, nextTerminalStream(state, event).state]).toEqual([
        state,
        event,
        expected[state][event],
      ]);
});

test("a stream wakes the daemon on start and on stale, and renews the watch when the relay is ready", () => {
  const effects = new Map<string, string[]>();
  for (const state of TERMINAL_STREAM_STATES)
    for (const event of TERMINAL_STREAM_EVENTS) {
      const result = nextTerminalStream(state, event).effects;
      if (result.length) effects.set(`${state}:${event}`, result);
    }
  expect(Object.fromEntries(effects)).toEqual({
    "idle:start": ["wake", "watch"],
    "subscribing:relay_ready": ["watch"],
    "subscribing:stale": ["wake"],
    "streaming:relay_ready": ["watch"],
    "streaming:stale": ["wake"],
    "reconnecting:relay_ready": ["watch"],
    "reconnecting:stale": ["wake"],
  });
});

test("only a streaming pane takes keystrokes", () => {
  expect(TERMINAL_STREAM_STATES.filter(terminalAcceptsInput)).toEqual([
    "streaming",
  ]);
});

test("a rung below type may only watch; type and owner may also type", () => {
  expect(
    Object.fromEntries(
      TERMINAL_RUNGS.map((rung) => [rung, terminalViewerPublish(rung)]),
    ),
  ).toEqual({
    view: ["terminal_watch"],
    suggest: ["terminal_watch"],
    drive: ["terminal_watch"],
    type: ["terminal_watch", "terminal_input"],
    owner: ["terminal_watch", "terminal_input"],
  });
});

function claims(
  subject: { kind: "user" | "machine"; id: string },
  publish: string[],
) {
  return JSON.stringify({
    v: 1,
    audience: "relay-1",
    subject,
    issued_at_ms: 1,
    grant_seq: 1,
    expires_at_ms: 2,
    grants: [{ ...hub, publish }],
  });
}

test("terminal grants split publish rights by subject", () => {
  const machine = { kind: "machine", id: "device-1" } as const;
  const user = { kind: "user", id: "user-1" } as const;
  const cases = [
    [machine, ["terminal_frame", "terminal_clipboard"], true],
    [machine, [], true],
    [machine, ["terminal_input"], false],
    [machine, ["terminal_watch"], false],
    [user, ["terminal_watch", "terminal_input"], true],
    [user, ["terminal_watch"], true],
    [user, [], true],
    [user, ["terminal_frame"], false],
    [user, ["terminal_clipboard"], false],
    [user, ["terminal_input", "terminal_input"], false],
    [user, ["presence"], false],
  ] as const;
  for (const [subject, publish, ok] of cases)
    expect([
      subject.kind,
      publish,
      parseRelayGrantClaims(claims(subject, [...publish])).ok,
    ]).toEqual([subject.kind, publish, ok]);
});

test("terminal frames carry exactly one of a screen or an error", () => {
  expect(parseRelayClientFrame(JSON.stringify(frame)).ok).toBe(true);
  expect(
    parseRelayClientFrame(
      JSON.stringify({ ...frame, screen: null, error: "pane is gone" }),
    ).ok,
  ).toBe(true);
  for (const bad of [
    { ...frame, error: "pane is gone" },
    { ...frame, screen: null },
  ])
    expect(parseRelayClientFrame(JSON.stringify(bad))).toEqual({
      ok: false,
      error: { code: "invalid_field", path: "$.screen" },
    });
  expect(
    parseRelayServerFrame(
      JSON.stringify({ ...frame, ...stamp, machine_id: "device-1" }),
    ).ok,
  ).toBe(true);
});

test("a screen over the screen cap or a wire over the terminal cap is refused", () => {
  const big = {
    ...frame,
    screen: { ...screen, text: "a".repeat(TERMINAL_MAX_SCREEN_BYTES + 1) },
  };
  expect(parseRelayClientFrame(JSON.stringify(big))).toEqual({
    ok: false,
    error: { code: "invalid_field", path: "$.screen.text" },
  });
  const fits = {
    ...frame,
    screen: { ...screen, text: "a".repeat(TERMINAL_MAX_SCREEN_BYTES) },
  };
  const wire = JSON.stringify(fits);
  expect(parseRelayClientFrame(wire).ok).toBe(true);
  expect(
    parseRelayClientFrame(wire.padEnd(RELAY_MAX_TERMINAL_FRAME_BYTES + 1)),
  ).toEqual({ ok: false, error: { code: "too_large", path: "$" } });
});

test("keystrokes are lowercase hex bytes up to the input cap", () => {
  const max = "0d".repeat(TERMINAL_MAX_INPUT_BYTES);
  expect(
    parseRelayClientFrame(JSON.stringify({ ...input, data: max })).ok,
  ).toBe(true);
  for (const data of [max + "0d", "", "0D", "abc", "zz"])
    expect(parseRelayClientFrame(JSON.stringify({ ...input, data }))).toEqual({
      ok: false,
      error: { code: "invalid_field", path: "$.data" },
    });
  const padded = JSON.stringify({ ...input, data: max }).padEnd(
    TERMINAL_MAX_INPUT_WIRE_BYTES + 1,
  );
  expect(parseRelayClientFrame(padded)).toEqual({
    ok: false,
    error: { code: "too_large", path: "$" },
  });
  expect(
    parseRelayServerFrame(
      JSON.stringify({ ...input, ...stamp, user_id: "user-1" }),
    ).ok,
  ).toBe(true);
});

test("the input ledger refuses a repeated or older sequence across reconnects", () => {
  const ledger = new TerminalInputLedger(2);
  expect(ledger.accept("user-1", "stream-1", 1)).toBe(true);
  expect(ledger.accept("user-1", "stream-1", 1)).toBe(false);
  expect(ledger.accept("user-1", "stream-1", 0)).toBe(false);
  expect(ledger.accept("user-1", "stream-1", 3)).toBe(true);
  expect(ledger.accept("user-1", "stream-1", 2)).toBe(false);
  expect(ledger.accept("user-2", "stream-1", 1)).toBe(true);
  expect(ledger.accept("user-1", "stream-1", 1.5)).toBe(false);
  expect(ledger.accept("user-1", "stream-2", 1)).toBe(true);
  expect(ledger.accept("user-2", "stream-1", 1)).toBe(false);
  expect(ledger.accept("user-1", "stream-1", 1)).toBe(true);
});

test("the watch lease lapses without renewal and interactivity needs a live lease", () => {
  const lease = new TerminalWatchLease(0, 100, 50);
  expect([lease.live(99), lease.live(100), lease.interactive(10)]).toEqual([
    true,
    false,
    false,
  ]);
  lease.renew(90, true);
  expect([
    lease.live(189),
    lease.interactive(139),
    lease.interactive(140),
  ]).toEqual([true, true, false]);
  lease.renew(95, false);
  expect([lease.live(194), lease.live(195)]).toEqual([true, false]);
  lease.renew(300, true);
  expect([lease.live(399), lease.interactive(349)]).toEqual([true, true]);
});

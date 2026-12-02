import { afterEach, describe, expect, test } from "bun:test";
import { TERMINAL_MAX_SCREEN_BYTES } from "@codecast/relay-contract";
import { setKnownValuesForTest } from "../known-value-redaction.js";
import {
  runPaneStream,
  capturePane,
  fitScreen,
  redactFrame,
  type PaneFrame,
  type PaneSnapshot,
} from "./paneStream.js";
import {
  PANE_CAPTURE_INTERVAL_MS,
  PANE_HEARTBEAT_MS,
  PANE_TYPING_INTERVAL_MS,
  bytesToHex,
  hexToBytes,
  isValidPaneTarget,
} from "@codecast/daemon/terminalStream";

function snap(frame: string): PaneSnapshot {
  return { frame, cols: 80, rows: 24, cursorX: 3, cursorY: 5 };
}

function harness(opts: {
  screens: Array<string | null> | ((tick: number) => string | null);
  watchUntil?: number;
  interactive?: boolean;
  inputs?: Record<number, number[][]>;
  accept?: (attempt: number) => boolean;
}) {
  const frames: PaneFrame[] = [];
  const writes: Array<{ at: number; bytes: number[] }> = [];
  const captures: number[] = [];
  let clock = 0;
  let tick = 0;
  let attempts = 0;
  const watchUntil = opts.watchUntil ?? 16_000;
  const screens = opts.screens;
  return {
    frames,
    writes,
    captures,
    now: () => clock,
    run: () =>
      runPaneStream("cc-test", {
        capture: () => {
          captures.push(clock);
          const s =
            typeof screens === "function"
              ? screens(tick)
              : screens[Math.min(tick, screens.length - 1)];
          tick++;
          return s === null ? null : snap(s);
        },
        relay: {
          publishFrame: (frame) => {
            if (opts.accept && !opts.accept(++attempts)) return false;
            frames.push(frame);
            return true;
          },
          publishClipboard: () => {},
          takeInput: () => {
            const runs = opts.inputs?.[tick] ?? [];
            if (opts.inputs) delete opts.inputs[tick];
            return runs;
          },
          watching: (now) => now < watchUntil,
          interactive: () => opts.interactive ?? false,
          close: () => {},
        },
        write: (_t, bytes) => {
          writes.push({ at: clock, bytes });
        },
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      }),
  };
}

const texts = (frames: PaneFrame[]) =>
  frames.map((frame) => frame.screen?.text ?? frame.error);

describe("runPaneStream", () => {
  afterEach(() => setKnownValuesForTest(null));

  test("an unchanged screen is sent once and then only on the heartbeat", async () => {
    const h = harness({ screens: () => "idle screen" });
    await h.run();
    expect(h.frames.length).toBe(1 + Math.floor(15_999 / PANE_HEARTBEAT_MS));
    expect(h.captures.length).toBe(16_000 / PANE_CAPTURE_INTERVAL_MS);
  });

  test("every change is sent with geometry and cursor", async () => {
    const h = harness({ screens: ["one", "two", "three"], watchUntil: 1000 });
    await h.run();
    expect(texts(h.frames).slice(0, 3)).toEqual(["one", "two", "three"]);
    expect(h.frames[0]).toEqual({
      screen: { text: "one", cols: 80, rows: 24, cursor_x: 3, cursor_y: 5 },
      error: null,
    });
  });

  test("a frame is redacted before it leaves: a Vault value printed in the pane never reaches the relay", async () => {
    setKnownValuesForTest([
      { value: "zz-pane-value-91c2", name: "zz-pane", vault: true },
    ]);
    const h = harness({
      screens: ["$ cast vault get zz-pane\nzz-pane-value-91c2\n$ "],
      watchUntil: 1,
    });
    await h.run();
    expect(texts(h.frames)).toEqual([
      "$ cast vault get zz-pane\n[redacted:known:zz-pane]\n$ ",
    ]);
  });

  test("a value wider than the pane, split across rows, is masked in every row it spans", () => {
    const value = "zzwide" + "q7".repeat(47);
    setKnownValuesForTest([{ value, name: "zz-wide", vault: true }]);
    const frame = [
      "$ echo $ZZ_WIDE",
      value.slice(0, 80),
      value.slice(80),
      "$ ",
    ].join("\n");
    const out = redactFrame(frame, 80).split("\n");
    expect(out).toEqual([
      "$ echo $ZZ_WIDE",
      "[redacted:known:zz-wide]",
      "",
      "$ ",
    ]);
    for (const row of out) expect(row).not.toContain(value.slice(80));
  });

  test("a color change inside a value does not hide it; rows with no secret keep their colors", () => {
    setKnownValuesForTest([
      { value: "zz-pane-value-91c2", name: "zz-pane", vault: true },
    ]);
    const frame = "\x1b[32m$\x1b[0m ls\nzz-pane-\x1b[31mvalue-91c2\x1b[0m";
    expect(redactFrame(frame, 80)).toBe(
      "\x1b[32m$\x1b[0m ls\n[redacted:known:zz-pane]",
    );
  });

  test("a frame with no secret leaves unchanged, full rows included", () => {
    const frame = ["a".repeat(80), "b", "\x1b[1mbold\x1b[0m"].join("\n");
    expect(redactFrame(frame, 80)).toBe(frame);
  });

  test("a lapsed lease stops the loop before it reads the pane", async () => {
    const h = harness({ screens: () => "x", watchUntil: 0 });
    await h.run();
    expect(h.captures).toEqual([]);
    expect(h.frames).toEqual([]);
  });

  test("the loop stops when viewers stop renewing", async () => {
    const h = harness({ screens: (t) => `screen ${t}`, watchUntil: 2_000 });
    await h.run();
    expect(h.now()).toBe(2_000);
    expect(h.captures.at(-1)).toBeLessThan(2_000);
  });

  test("a vanished pane reports once and stops", async () => {
    const h = harness({ screens: ["live", null] });
    await h.run();
    expect(texts(h.frames)).toEqual(["live", "pane is gone"]);
    expect(h.frames[1]).toEqual({ screen: null, error: "pane is gone" });
  });

  test("a frame the relay could not take is sent again, so no screen is lost", async () => {
    const h = harness({
      screens: ["first", "second", "second", "second"],
      watchUntil: 2_000,
      accept: (attempt) => attempt !== 2,
    });
    await h.run();
    expect(texts(h.frames).slice(0, 2)).toEqual(["first", "second"]);
  });

  test("a screen over the frame cap loses colors first, then its oldest rows", () => {
    const row = "\x1b[31m" + "x".repeat(70) + "\x1b[0m";
    const big = Array.from({ length: 2_500 }, () => row).join("\n");
    const fitted = fitScreen(big);
    expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(
      TERMINAL_MAX_SCREEN_BYTES,
    );
    expect(fitted).not.toContain("\x1b");
    expect(big.endsWith(fitted.split("\n").at(-1)!)).toBe(false);
    expect(fitted.split("\n").at(-1)).toBe("x".repeat(70));
    expect(fitScreen("small")).toBe("small");
  });
});

describe("runPaneStream typing", () => {
  test("keystrokes from the relay are typed into the pane in order", async () => {
    const h = harness({
      screens: () => "prompt",
      inputs: { 1: [[0x68, 0x69], [0x0d]] },
      watchUntil: 1_000,
    });
    await h.run();
    expect(h.writes.map((write) => write.bytes)).toEqual([
      [0x68, 0x69],
      [0x0d],
    ]);
  });

  test("a lone Esc and the key after it go in as separate writes", async () => {
    const h = harness({
      screens: () => "prompt",
      inputs: { 1: [[0x1b, 0x1b, 0x5b, 0x41]] },
      watchUntil: 1_000,
    });
    await h.run();
    expect(h.writes.map((write) => write.bytes)).toEqual([
      [0x1b],
      [0x1b, 0x5b, 0x41],
    ]);
  });

  test("a keystroke is followed by an immediate re-capture, not a sleep", async () => {
    const h = harness({
      screens: (t) => (t < 2 ? "prompt" : "prompt hi"),
      inputs: { 1: [[0x68, 0x69]] },
      watchUntil: 1_000,
    });
    await h.run();
    expect(h.writes[0]!.at).toBe(0);
    expect(h.captures.slice(0, 2)).toEqual([0, 0]);
  });

  test("typing speeds the loop up, and it settles back on its own", async () => {
    const h = harness({
      screens: (t) => `screen ${t}`,
      inputs: { 1: [[0x61]] },
      watchUntil: 6_000,
    });
    await h.run();
    const gaps = h.captures.slice(1).map((at, i) => at - h.captures[i]!);
    expect(gaps.slice(1, 10)).toEqual(Array(9).fill(PANE_TYPING_INTERVAL_MS));
    expect(gaps.at(-1)).toBe(PANE_CAPTURE_INTERVAL_MS);
  });

  test("a focused viewer gets the typing cadence on a pane that never changes", async () => {
    const h = harness({
      screens: () => "static",
      interactive: true,
      watchUntil: 1_000,
    });
    await h.run();
    expect(h.captures.length).toBe(1_000 / PANE_TYPING_INTERVAL_MS);
    expect(h.frames.length).toBe(1);
  });
});

describe("hex transport", () => {
  test("round-trips every byte value, including NUL and high bytes", () => {
    const all = new Uint8Array(256);
    for (let i = 0; i < 256; i++) all[i] = i;
    expect(hexToBytes(bytesToHex(all))).toEqual([...all]);
  });

  test("survives the sequences a terminal actually sends", () => {
    for (const seq of ["\x1b[A", "\x03", "\x1b", "\r", "\x7f", "é", "🎉"]) {
      const bytes = new TextEncoder().encode(seq);
      expect(hexToBytes(bytesToHex(bytes))).toEqual([...bytes]);
    }
  });

  test("rejects anything that isn't clean lowercase hex", () => {
    for (const bad of ["6", "6g", "0X41", "68 69", "ABCD"])
      expect(hexToBytes(bad)).toBeNull();
  });

  test("empty means empty, not invalid", () => {
    expect(hexToBytes("")).toEqual([]);
  });
});

describe("isValidPaneTarget", () => {
  test("accepts the pane names the daemon actually mints", () => {
    for (const t of [
      "cc-abc123",
      "cast-term-1a2b",
      "cc-resume-f61304a3:0.0",
      "codex-x1:1.2",
    ]) {
      expect(isValidPaneTarget(t)).toBe(true);
    }
  });

  test("rejects junk, format characters and empty targets", () => {
    for (const t of [
      "",
      "a b",
      "a;b",
      "#{pane_id}",
      "$(whoami)",
      "a".repeat(121),
    ]) {
      expect(isValidPaneTarget(t)).toBe(false);
    }
  });
});

describe("capturePane", () => {
  test("refuses an invalid target before ever spawning tmux", () => {
    expect(capturePane("#{pane_id}")).toBeNull();
  });
});

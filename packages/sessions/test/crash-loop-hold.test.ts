import { describe, expect, test } from "bun:test";
import {
  holdRecheckAt,
  recordQuickFailure,
  startGate,
  type StartHold,
} from "../src/crash-loop-hold";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function failMany(count: number, gapMs: number, from = 0) {
  let hold: StartHold | undefined;
  let held = 0;
  let admitted = 0;
  let at = from;
  for (let i = 0; i < count; i++) {
    if (startGate(hold, at).admit) {
      admitted++;
      const result = recordQuickFailure(hold, at, "agent exited");
      hold = result.hold;
      if (result.held) held++;
    }
    at += gapMs;
  }
  return { hold, held, admitted, at };
}

describe("the crash-loop start hold", () => {
  test("six quick failures in ten minutes hold the next start", () => {
    const run = failMany(10, MINUTE);
    expect(run.admitted).toBe(6);
    expect(run.held).toBe(1);
    expect(run.hold?.held_until).toBe(5 * MINUTE + 30 * MINUTE);
    expect(startGate(run.hold, 9 * MINUTE)).toMatchObject({
      admit: false,
      until: 35 * MINUTE,
    });
  });

  test("five failures in the window do not hold", () => {
    const run = failMany(5, MINUTE);
    expect(run.held).toBe(0);
    expect(startGate(run.hold, run.at).admit).toBe(true);
  });

  test("failures slower than the window never hold", () => {
    const run = failMany(50, 2 * MINUTE + 1);
    expect(run.held).toBe(0);
    expect(run.admitted).toBe(50);
  });

  test("each failure after a hold escalates 30 minutes, 2 hours, 8 hours, then stops", () => {
    let { hold } = failMany(6, MINUTE);
    const waits: Array<number | null> = [];
    let at = 5 * MINUTE;
    for (let i = 0; i < 3; i++) {
      const gate = startGate(hold, at);
      if (gate.admit) throw new Error("expected a hold");
      waits.push(gate.until === null ? null : gate.until - at);
      at = gate.until!;
      expect(startGate(hold, at).admit).toBe(true);
      hold = recordQuickFailure(hold, at, "agent exited").hold;
    }
    expect(waits).toEqual([30 * MINUTE, 2 * HOUR, 8 * HOUR]);
    const stop = startGate(hold, at + 1000 * HOUR);
    expect(stop).toMatchObject({ admit: false, until: null, level: 4 });
    expect(holdRecheckAt(hold)).toBeNull();
  });

  test("a failure reported while held changes nothing", () => {
    const { hold } = failMany(6, MINUTE);
    const again = recordQuickFailure(hold, 6 * MINUTE, "late report");
    expect(again.held).toBe(false);
    expect(again.hold).toBe(hold!);
  });

  test("a failure at the window edge still counts, and a slightly earlier clock keeps the count", () => {
    let hold: StartHold | undefined;
    for (let i = 0; i < 5; i++)
      hold = recordQuickFailure(hold, i * 2 * MINUTE, "boom").hold;
    const edge = recordQuickFailure(hold, 10 * MINUTE, "boom");
    expect(edge.held).toBe(true);
    let skewed: StartHold | undefined;
    for (const at of [0, MINUTE, 2 * MINUTE, 3 * MINUTE, 4 * MINUTE])
      skewed = recordQuickFailure(skewed, at, "boom").hold;
    expect(recordQuickFailure(skewed, 4 * MINUTE - 500, "boom").held).toBe(
      true,
    );
  });

  test("one recheck per hold", () => {
    const { hold } = failMany(6, MINUTE);
    const at = holdRecheckAt(hold);
    expect(at).toBe(hold!.held_until!);
    expect(holdRecheckAt({ ...hold!, recheck_at: at! })).toBeNull();
  });
});

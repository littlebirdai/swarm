import { describe, expect, test } from "bun:test";
import {
  brakeSampleOf,
  createBackgroundStartHolds,
  isBackgroundStart,
} from "./host-memory-brake.js";

describe("host memory brake wiring", () => {
  test("a resource sample becomes a brake sample with its swap counters", () => {
    expect(
      brakeSampleOf({
        at: 5,
        memoryTotal: 10,
        memoryAvailable: 2,
        memoryAvailableIsEstimate: true,
        pressure: "critical",
        load1: 1,
        logicalCpus: 4,
        swapUsedBytes: 7,
        swapInBytes: 9,
      }),
    ).toEqual({
      at: 5,
      pressure: "critical",
      swapUsedBytes: 7,
      swapInBytes: 9,
    });
  });

  test("only a start marked background is held", () => {
    const args = (extra: object) =>
      JSON.stringify({ conversation_id: "c1", ...extra });
    expect(
      isBackgroundStart({
        command: "start_session",
        args: args({ start_priority: "background" }),
      }),
    ).toBe(true);
    expect(
      isBackgroundStart({ command: "start_session", args: args({}) }),
    ).toBe(false);
    expect(
      isBackgroundStart({
        command: "resume_session",
        args: args({ start_priority: "background" }),
      }),
    ).toBe(false);
    expect(isBackgroundStart({ command: "start_session", args: "{" })).toBe(
      false,
    );
  });

  test("a kill cancels a held start, and a held start that ends is admitted", async () => {
    const lines: string[] = [];
    const release: Array<() => void> = [];
    const holds = createBackgroundStartHolds({
      hold: (signal) =>
        new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")));
          release.push(() =>
            resolve({ via: "max-hold", heldMs: 600_000, reason: "pressure" }),
          );
        }),
      log: (line) => lines.push(line),
    });
    const killed = holds.hold("conversation-a");
    const kept = holds.hold("conversation-b");
    expect(holds.heldCount()).toBe(2);
    expect(holds.cancel("conversation-a")).toBe(true);
    expect(await killed).toBe("cancelled");
    release[1]();
    expect(await kept).toBe("admitted");
    expect(holds.heldCount()).toBe(0);
    expect(lines).toEqual([
      "[BRAKE] background start conv=conversation admitted (max-hold) after 600s: pressure",
    ]);
  });

  test("a hold that fails opens the start", async () => {
    const holds = createBackgroundStartHolds({
      hold: () => Promise.reject(new Error("supervisor gone")),
      log: () => {},
    });
    expect(await holds.hold("conversation-c")).toBe("admitted");
  });
});

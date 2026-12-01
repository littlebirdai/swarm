import { describe, expect, test } from "bun:test";
import {
  decideStart,
  MEMORY_BRAKE_DEFAULTS,
  worstMemoryWindow,
} from "../src/memory-brake";

const NOW = 1_000_000_000;
const GIB = 1024 ** 3;

describe("worstMemoryWindow", () => {
  test("keeps the worst pressure and the swap-in sum of the last three minutes", () => {
    expect(
      worstMemoryWindow(
        [
          { at: NOW - 200_000, pressure: "critical", swapInBytes: 0 },
          { at: NOW - 150_000, pressure: "elevated", swapInBytes: GIB },
          { at: NOW - 90_000, pressure: "normal", swapInBytes: GIB + 100 },
          { at: NOW - 30_000, pressure: "normal", swapInBytes: GIB + 300 },
        ],
        NOW,
      ),
    ).toEqual({
      worstPressure: "elevated",
      swapInBytes: 300,
      swapGrowthBytes: 0,
      samples: 3,
    });
  });

  test("measures swap growth from the lowest earlier point and ignores a counter reset", () => {
    const window = worstMemoryWindow(
      [
        { at: NOW - 150_000, pressure: "normal", swapUsedBytes: 3 * GIB },
        {
          at: NOW - 90_000,
          pressure: "normal",
          swapUsedBytes: GIB,
          swapInBytes: 5 * GIB,
        },
        {
          at: NOW - 30_000,
          pressure: "normal",
          swapUsedBytes: 2.5 * GIB,
          swapInBytes: 10,
        },
      ],
      NOW,
    );
    expect(window.swapGrowthBytes).toBe(1.5 * GIB);
    expect(window.swapInBytes).toBe(0);
  });

  test("a fresh sample from a host clock a little ahead still counts", () => {
    expect(
      decideStart(
        [{ at: NOW + 2_000, pressure: "critical" }],
        { urgent: false, activeRuns: 1 },
        NOW,
      ),
    ).toMatchObject({ admit: false });
    expect(
      worstMemoryWindow(
        [{ at: NOW + 5 * 60_000 + 1, pressure: "critical" }],
        NOW,
      ).samples,
    ).toBe(0);
  });

  test("a window of unknown readings reports unknown, not normal", () => {
    expect(
      worstMemoryWindow(
        [
          { at: NOW - 60_000, pressure: "unknown" },
          { at: NOW - 30_000, pressure: "unknown" },
        ],
        NOW,
      ).worstPressure,
    ).toBe("unknown");
    expect(
      worstMemoryWindow(
        [
          { at: NOW - 60_000, pressure: "unknown" },
          { at: NOW - 30_000, pressure: "normal" },
        ],
        NOW,
      ).worstPressure,
    ).toBe("normal");
  });

  test("a stale window reads as unknown, so the brake fails open", () => {
    expect(
      decideStart(
        [{ at: NOW - 150_000, pressure: "critical" }],
        { urgent: false, activeRuns: 3 },
        NOW,
      ),
    ).toEqual({ admit: true, via: "clear", reason: null });
  });
});

describe("decideStart", () => {
  test("holds until the maximum hold, then admits", () => {
    const samples = [{ at: NOW - 10_000, pressure: "critical" as const }];
    expect(
      decideStart(samples, { urgent: false, activeRuns: 1 }, NOW),
    ).toMatchObject({
      admit: false,
      heldSince: NOW,
      releaseAt: NOW + MEMORY_BRAKE_DEFAULTS.maxHoldMs,
    });
    expect(
      decideStart(
        samples,
        {
          urgent: false,
          activeRuns: 1,
          heldSince: NOW - MEMORY_BRAKE_DEFAULTS.maxHoldMs,
        },
        NOW,
      ),
    ).toMatchObject({ admit: true, via: "max-hold" });
  });
});

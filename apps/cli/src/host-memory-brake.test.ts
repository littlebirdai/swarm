import { expect, test } from "bun:test";
import { brakeSampleOf } from "./host-memory-brake.js";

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
  ).toEqual({ at: 5, pressure: "critical", swapUsedBytes: 7, swapInBytes: 9 });
});

import { expect, test } from "bun:test";
import { DAEMON_STOP_SIGKILL_MS, SHUTDOWN_FLUSH_MS } from "./shutdownBudget.js";

test("the retry flush budget leaves room under the stop deadline", () => {
  expect(SHUTDOWN_FLUSH_MS).toBeLessThan(15_000);
  expect(SHUTDOWN_FLUSH_MS * 2).toBeLessThanOrEqual(DAEMON_STOP_SIGKILL_MS);
});

import { expect, test } from "bun:test";
import { initialConnectionState } from "./connection-machine";
import { createStorageHealth } from "./storage-health";

test("journal recovery leaves the cache error and silent fallback clears only the cache error", () => {
  const decisions: Array<{
    cacheError: string | null;
    journalError: string | null;
  }> = [];
  const health = createStorageHealth((value) => decisions.push(value));
  const base = initialConnectionState(false);
  health.cache({ ...base, kind: "memoryOnly", reason: "opfsQuota" });
  health.stall(true);
  health.journal(new DOMException("disk full", "QuotaExceededError"));
  health.stall(false);
  expect(decisions.at(-1)).toEqual({
    cacheError: "opfsQuota",
    journalError: "journalQuota",
  });
  health.journal(null);
  expect(decisions.at(-1)).toEqual({
    cacheError: "opfsQuota",
    journalError: null,
  });
  health.block(true);
  health.journal(null);
  expect(decisions.at(-1)).toEqual({
    cacheError: "opfsQuota",
    journalError: "blocked",
  });
  health.block(false);
  expect(decisions.at(-1)).toEqual({
    cacheError: "opfsQuota",
    journalError: null,
  });
  health.stall(true);
  health.cache({ ...base, kind: "memoryOnly", reason: "panelNoOwner" });
  expect(decisions.at(-1)).toEqual({
    cacheError: null,
    journalError: "stalled",
  });
});

test("signedOut clears a stalled journal even with no retry queue", () => {
  const results: Array<{ journalError: string | null }> = [];
  const health = createStorageHealth((value) => results.push(value));
  health.stall(true);
  expect(results.at(-1)?.journalError).toBe("stalled");
  health.cache({ ...initialConnectionState(false), kind: "signedOut" });
  expect(results.at(-1)?.journalError).toBeNull();
});

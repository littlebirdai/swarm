import { expect, test } from "bun:test";
import { acquireCacheLock } from "./cache-locks";
import type { LockAdapter } from "./protocol";

test("canceling a queued attempt cannot hold the lock after a late grant", async () => {
  const late = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const locks: LockAdapter = {
    async request(_name, _signal, grant) {
      await late.promise;
      await grant();
      released.resolve();
    },
  };
  const attempt = new AbortController();
  const waiting = acquireCacheLock(locks, "owner", attempt.signal);
  await Promise.resolve();
  attempt.abort(new Error("Attempt canceled"));
  await expect(waiting).rejects.toThrow("Attempt canceled");
  late.resolve();
  await released.promise;
});

test("a granted lease stays held until the owner aborts its transaction and releases it", async () => {
  const attempt = new AbortController();
  let holding = false;
  const locks: LockAdapter = {
    async request(_name, _signal, grant) {
      holding = true;
      const hold = grant();
      attempt.abort();
      await hold;
      holding = false;
    },
  };
  const lease = await acquireCacheLock(locks, "owner", attempt.signal);
  expect(holding).toBe(true);
  lease.release();
  await lease.lost;
  expect(holding).toBe(false);
});

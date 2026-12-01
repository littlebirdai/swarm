import type { Sqlite3Static } from "@sqlite.org/sqlite-wasm";
import { expect, test } from "bun:test";
import { epoch } from "./__tests__/ownership-harness";
import {
  cleanupStaleEpochDirectories,
  openOpfsSahPoolDatabase,
} from "./driver";
import { retryPoolCopy } from "./pool-copy-retry";
import { epochDirectory, epochLockName } from "./protocol";

test("SAH copy retry removes partial targets and applies the capped contention backoff", async () => {
  const actions: string[] = [];
  let attempts = 0;
  const result = await retryPoolCopy(
    async () => {
      actions.push("copy");
      if (++attempts <= 3)
        throw new DOMException(
          "SAH already open",
          "NoModificationAllowedError",
        );
      return "copied";
    },
    async () => {
      actions.push("remove");
    },
    async () => {
      actions.push("quota");
    },
    async (ms) => {
      actions.push(`wait ${ms}`);
    },
  );
  expect(result).toBe("copied");
  expect(actions).toEqual([
    "copy",
    "remove",
    "wait 40",
    "copy",
    "remove",
    "wait 120",
    "copy",
    "remove",
    "wait 120",
    "copy",
  ]);
});

test("SAH copy retries quota once and does not treat a missing source as contention", async () => {
  let removals = 0;
  let cleanups = 0;
  const remove = async () => {
    removals++;
  };
  const cleanup = async () => {
    cleanups++;
  };
  const noWait = async () => {
    throw new Error("Unexpected contention");
  };
  await expect(
    retryPoolCopy(
      async () => {
        throw new DOMException("Full", "QuotaExceededError");
      },
      remove,
      cleanup,
      noWait,
    ),
  ).rejects.toThrow("Full");
  await expect(
    retryPoolCopy(
      async () => {
        throw new DOMException("Missing", "NotFoundError");
      },
      remove,
      cleanup,
      noWait,
    ),
  ).rejects.toThrow("Missing");
  expect({ removals, cleanups }).toEqual({ removals: 1, cleanups: 1 });
});

test("OPFS cleanup preserves the published, held and reserved generations", async () => {
  const candidates = [
    epoch(),
    epoch(2),
    epoch(3),
    epoch(4),
    epoch(5),
    epoch(1, 2),
    { ...epoch(), schemaVersion: 117 },
  ];
  const removed: string[] = [];
  const name = (entry: ReturnType<typeof epoch>) =>
    epochDirectory(entry).slice(1);
  await cleanupStaleEpochDirectories(epoch(2), {
    keep: epoch(5),
    getHeldLocks: async () => new Set([epochLockName(epoch(3))]),
    getRoot: async () => ({
      async *entries() {
        for (const item of candidates) yield [name(item), {}];
      },
      async removeEntry(entry) {
        removed.push(entry);
      },
    }),
  });
  expect(removed).toEqual([name(epoch()), name(epoch(4))]);
});

test("OPFS open retries contention and closes its database and pool once", async () => {
  let attempts = 0;
  const operations: string[] = [];
  const sqlite = {
    async installOpfsSAHPoolVfs() {
      if (++attempts === 1)
        throw new DOMException(
          "SAH already open",
          "NoModificationAllowedError",
        );
      return {
        isPaused: () => false,
        pauseVfs() {
          operations.push("pause");
        },
        OpfsSAHPoolDb: class {
          exec() {
            operations.push("configure");
          }
          close() {
            operations.push("close");
          }
        },
      };
    },
  } as unknown as Sqlite3Static;
  const opened = await openOpfsSahPoolDatabase(sqlite, epoch());
  await opened.close();
  await opened.close();
  expect(attempts).toBe(2);
  expect(operations).toEqual(["configure", "close", "pause"]);
});

test("OPFS open hands quota failures back without consuming contention retries", async () => {
  let attempts = 0;
  const sqlite = {
    async installOpfsSAHPoolVfs() {
      attempts++;
      throw new DOMException("Disk full", "QuotaExceededError");
    },
  } as unknown as Sqlite3Static;
  await expect(openOpfsSahPoolDatabase(sqlite, epoch())).rejects.toThrow(
    "Disk full",
  );
  expect(attempts).toBe(1);
});

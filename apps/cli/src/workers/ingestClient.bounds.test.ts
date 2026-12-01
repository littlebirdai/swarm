import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  configureDaemonWorkers,
  closeDaemonWorkers,
  ingestWorkerHost,
} from "./bridge.js";
import { WorkerUnavailable } from "./host.js";
import {
  readTranscriptIngest,
  serializeTranscript,
  IngestDeadlineExceeded,
  IngestCapacityError,
  ingestIdentity,
  retryOnIngestCapacity,
  awaitDeliveryEcho,
  ORDINARY_RESERVATIONS,
} from "./ingest-client.js";
import { ingestTokens } from "./ingestTransport.js";
import { checkTranscriptDeadline } from "./ingestDeadline.js";

test("expired reservations never release a held continuation into successor state", async () => {
  let release!: () => void,
    settled = false,
    position = 0;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const order: string[] = [];
  const first = serializeTranscript(
    "held-session",
    () =>
      serializeTranscript("held-file", async () => {
        await blocked;
        order.push("old resumed");
        checkTranscriptDeadline();
        position++;
      }),
    { timeoutMs: 5 },
  ).then(
    () => {
      settled = true;
      return null;
    },
    (error) => {
      settled = true;
      return error;
    },
  );
  const expired = serializeTranscript(
    "held-session",
    async () => {
      order.push("expired ran");
    },
    { timeoutMs: 5 },
  ).catch((error) => error);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(await expired).toBeInstanceOf(IngestDeadlineExceeded);
  expect(settled).toBe(false);
  let successorRan = false;
  const next = serializeTranscript("held-session", async () => {
    successorRan = true;
    order.push("new ran");
    position++;
  });
  await new Promise((resolve) => setImmediate(resolve));
  expect(successorRan).toBe(false);
  release();
  expect(await first).toBeInstanceOf(IngestDeadlineExceeded);
  await next;
  expect(order).toEqual(["old resumed", "new ran"]);
  expect(position).toBe(1);
});
// 2026-11-05: a pass hung on a local file read for 2h56m. Its successors on
// the same transcript must still wait for it (above), but nothing else may:
// other transcripts run, and every waiter that gives up returns its slot, so
// one stuck pass cannot use up the daemon's transcript reservations.
test("an expired pass still holding its lock blocks its own transcript and no other", async () => {
  let release!: () => void, owning!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const owned = new Promise<void>((resolve) => {
    owning = resolve;
  });
  const stuck = serializeTranscript(
    "stuck-session",
    async () => {
      owning();
      await blocked;
    },
    { timeoutMs: 20 },
  ).catch((error) => error);
  await owned;
  let successorRan = false;
  const successor = serializeTranscript("stuck-session", async () => {
    successorRan = true;
  });
  await expect(
    serializeTranscript("other-session", async () => "other synced"),
  ).resolves.toBe("other synced");
  // Long past the holder's deadline, and past any unwinding allowance a
  // bounded lock might give it: the successor still has not run.
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  expect(successorRan).toBe(false);
  release();
  expect(await stuck).toBeInstanceOf(IngestDeadlineExceeded);
  await successor;
  expect(successorRan).toBe(true);
});
test("waiters that give up free their slots while the pass ahead is still hung", async () => {
  let release!: () => void, owning!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const owned = new Promise<void>((resolve) => {
    owning = resolve;
  });
  const holder = serializeTranscript("stuck-owner", async () => {
    owning();
    await blocked;
  });
  await owned;
  const waiters = Array.from({ length: ORDINARY_RESERVATIONS - 1 }, () =>
    serializeTranscript("stuck-owner", async () => "ran", {
      timeoutMs: 30,
    }).catch((error) => error),
  );
  const gaveUp = await Promise.all(waiters);
  expect(gaveUp.every((error) => error instanceof IngestDeadlineExceeded)).toBe(
    true,
  );
  await expect(
    serializeTranscript("unrelated-owner", async () => 42),
  ).resolves.toBe(42);
  release();
  await holder;
  await expect(
    serializeTranscript("stuck-owner", async () => "after"),
  ).resolves.toBe("after");
});
test("a sweep refused for capacity syncs its transcript once a reservation frees, instead of skipping it", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holders = Array.from({ length: ORDINARY_RESERVATIONS }, (_, i) =>
    serializeTranscript(`busy-${i}`, () => blocked),
  );
  await expect(
    serializeTranscript("swept-file", async () => {}),
  ).rejects.toBeInstanceOf(IngestCapacityError);
  let attempts = 0,
    synced = false;
  const swept = retryOnIngestCapacity(
    () => {
      attempts++;
      return serializeTranscript("swept-file", async () => {
        synced = true;
      });
    },
    { waitMs: 60_000 },
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(synced).toBe(false);
  release();
  await Promise.all(holders);
  await swept;
  expect(synced).toBe(true);
  expect(attempts).toBe(2);
  let other = 0;
  await expect(
    retryOnIngestCapacity(async () => {
      other++;
      throw new Error("parse");
    }),
  ).rejects.toThrow("parse");
  expect(other).toBe(1);
});
test("a session just typed into still syncs when ordinary passes hold every slot they may take", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holders = Array.from({ length: ORDINARY_RESERVATIONS }, (_, i) =>
    serializeTranscript(`ingest-session:flood-${i}`, () => blocked),
  );
  await expect(
    serializeTranscript("ingest-session:new-subagent", async () => {}),
  ).rejects.toBeInstanceOf(IngestCapacityError);
  await expect(
    serializeTranscript("ingest-session:recipient", async () => {}),
  ).rejects.toBeInstanceOf(IngestCapacityError);
  awaitDeliveryEcho("recipient");
  await expect(
    serializeTranscript("ingest-session:recipient", async () => "echo synced"),
  ).resolves.toBe("echo synced");
  awaitDeliveryEcho("expired", Date.now() - 6 * 60_000);
  await expect(
    serializeTranscript("ingest-session:expired", async () => {}),
  ).rejects.toBeInstanceOf(IngestCapacityError);
  release();
  await Promise.all(holders);
});

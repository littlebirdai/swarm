import { afterEach, expect, test } from "bun:test";
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createSqliteWorkerClient } from "./worker-client";
import {
  clientOptions,
  removeTempDirs,
  tempDir,
  delay,
} from "./__tests__/client-harness";
import {
  createFakeJournal,
  createTestAuth,
  patch,
  waitUntil,
} from "./__tests__/worker-testkit";
import { createWriteBuffer } from "./write-buffer";
import { epochDirectory, type WorkerSpawner } from "./protocol";
import type { BrowserCacheTracker } from "./browser-transport";
import type { ConnectionState } from "./connection-machine";

afterEach(removeTempDirs);

test.each(["messages", "userMessages"] as const)(
  "requeue keeps failed %s when a different conversation field arrives",
  (older) => {
    const buffer = createWriteBuffer();
    const messages = { rows: [{ _id: "message" }], pagination: {} };
    const userMessages = [{ _id: "user-message" }];
    buffer.ensure("userA").conversations.set("c", {
      messages: older === "messages" ? messages : undefined,
      userMessages: older === "userMessages" ? userMessages : undefined,
    });
    const failed = buffer.take()!;
    buffer.ensure("userA").conversations.set("c", {
      messages: older === "userMessages" ? messages : undefined,
      userMessages: older === "messages" ? userMessages : undefined,
    });
    buffer.requeue(failed);
    expect(buffer.take()?.conversations.get("c")).toEqual({
      messages,
      userMessages,
    });
  },
);

test("a flush attempted during tokenHold replays after tokenReleased", async () => {
  type Listener = Parameters<
    NonNullable<BrowserCacheTracker["subscribeTokenState"]>
  >[0];
  let listener: Listener | undefined;
  let held = false;
  const phases: ConnectionState["kind"][] = [];
  const client = createSqliteWorkerClient(
    clientOptions(tempDir("held-flush-"), {
      auth: {
        ...createTestAuth(),
        current: () => (held ? null : "userA"),
        tokenState: () => (held ? "unreadable" : "named"),
        subscribeTokenState(fn) {
          listener = fn;
          return () => {
            listener = undefined;
          };
        },
      },
      onConnectionState: (state) => phases.push(state.kind),
    }),
  );
  try {
    await client.loadCache(["sessions"]);
    const row = { _id: "held", updated_at: Date.now() };
    client.writePatches([patch("sessions", row._id)], {
      sessions: { held: row },
    });
    held = true;
    listener?.({ tokenState: "unreadable", source: "sibling" });
    expect(phases.at(-1)).toBe("tokenHold");
    await client.flushPersistence();
    expect(phases.at(-1)).toBe("tokenHold");
    held = false;
    listener?.({ tokenState: "named", source: "sibling" });
    await waitUntil(() => phases.at(-1) === "ready");
    await client.flushPersistence();
    expect(await client.loadCache(["sessions"])).toEqual({
      sessions: { held: row },
    });
  } finally {
    await client.close();
  }
});

test.each(["cache", "conversation", "references", "delete"] as const)(
  "a cold %s request uses memory populated during owner read",
  async (op) => {
    const journal = createFakeJournal();
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const update = journal.owner.update;
    journal.owner.update = async (...args) => {
      reached.resolve();
      await release.promise;
      return update(...args);
    };
    const client = createSqliteWorkerClient(
      clientOptions(tempDir("cold-memory-"), {
        journal,
        opfsSupported: () => false,
      }),
    );
    const doc = { _id: "doc", workspace: "user:userA" };
    const message = { _id: "message", timestamp: 12 };
    try {
      const operation = {
        cache: () => client.loadCache(["docDetails"]),
        conversation: () => client.loadConversationMessages("c"),
        references: () => client.readCachedDocDetails?.(),
        delete: () =>
          client.deleteInvalidatedDocDetails?.([doc._id], () => true),
      }[op]();
      await reached.promise;
      client.writePatches([patch("docDetails", doc._id)], {
        docDetails: { doc },
      });
      client.writeConversationMessages("c", [message], {});
      release.resolve();
      const result = await operation;
      expect(client.isMemoryFallback()).toBe(true);
      switch (op) {
        case "cache":
          expect(result).toEqual({ docDetails: { doc } });
          break;
        case "conversation":
          expect(result).toMatchObject({ messages: [message] });
          break;
        case "references":
          expect(result).toEqual([{ ...doc, cachedAt: null }]);
          break;
        case "delete":
          expect(result).toEqual([doc._id]);
          expect(await client.loadCache(["docDetails"])).toBeNull();
          break;
      }
    } finally {
      release.resolve();
      await client.close();
    }
  },
);

test("a delete that fails while draining is retried on the copied generation", async () => {
  const dir = tempDir("draining-delete-");
  const phases: ConnectionState["kind"][] = [];
  const options = clientOptions(dir, {
    onConnectionState: (state) => phases.push(state.kind),
  });
  let rejectDelete: (() => void) | undefined;
  let closeOld: (() => void) | undefined;
  const spawnWorker: WorkerSpawner = (epoch, receive, fail) => {
    const worker = options.spawnWorker(epoch, receive, fail);
    return {
      terminate: () => worker.terminate(),
      postMessage(message) {
        const request = message as {
          type?: string;
          op?: string;
          id?: string;
          epochId?: string;
        };
        if (epoch.generation === 1 && request.op === "deleteDocDetails") {
          rejectDelete = () =>
            receive({
              type: "response",
              id: request.id,
              epochId: request.epochId,
              workerId: "w-1",
              ok: false,
              code: "write-failed",
              error: "lost",
            });
        } else if (epoch.generation === 1 && request.type === "close") {
          closeOld = () => worker.postMessage(message);
        } else worker.postMessage(message);
      },
    };
  };
  const client = createSqliteWorkerClient({ ...options, spawnWorker });
  try {
    await client.loadCache(["docDetails"]);
    const doc = { _id: "doc", workspace: "user:userA" };
    client.writePatches([patch("docDetails", doc._id)], {
      docDetails: { doc },
    });
    await client.flushPersistence();
    const old = client.currentEpoch()!;
    const next = { ...old, generation: 2 };
    const fresh = join(dir, epochDirectory(next));
    mkdirSync(fresh, { recursive: true });
    copyFileSync(
      join(dir, epochDirectory(old), "cache.sqlite3"),
      join(fresh, "cache.sqlite3"),
    );
    const deleting = client.deleteInvalidatedDocDetails!([doc._id], () => true);
    await waitUntil(() => Boolean(rejectDelete));
    options.epochStore.write(next);
    await waitUntil(() => Boolean(closeOld));
    expect(phases.at(-1)).toBe("draining");
    rejectDelete!();
    await delay(0);
    closeOld!();
    expect(await deleting).toEqual([doc._id]);
    expect(await client.loadCache(["docDetails"])).toBeNull();
  } finally {
    closeOld?.();
    await client.close();
  }
});

test("an explicit sign-out is not a reset while the principal is still named", async () => {
  const journal = createFakeJournal();
  let sweeps = 0;
  journal.sweepPendingInput = () => {
    sweeps++;
  };
  const auth = createTestAuth();
  const client = createSqliteWorkerClient(
    clientOptions(tempDir("signout-reason-"), { auth, journal }),
  );
  try {
    await client.loadCache(["sessions"]);
    sweeps = 0;
    await client.purgeLocalCache({ reason: "sign-out" });
    expect(auth.current()).toBe("userA");
    expect(sweeps).toBe(1);
  } finally {
    await client.close();
  }
});

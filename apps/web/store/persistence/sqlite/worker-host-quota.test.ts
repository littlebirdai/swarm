import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { driverFor, epoch } from "./__tests__/ownership-harness";
import {
  epochId,
  type SqliteWorkerAnnouncement,
  type SqliteWorkerResponse,
} from "./protocol";
import { createSqliteWorkerHost } from "./worker-host";

test("a peer disk-full write retries once and announces the published epoch", async () => {
  const db = new Database(":memory:");
  const active = epoch();
  const id = epochId(active);
  let writes = 0;
  let cleanups = 0;
  const channels = new Map<string, (data: unknown) => void>();
  const messages: unknown[] = [];
  const toOwner: (SqliteWorkerAnnouncement | SqliteWorkerResponse)[] = [];
  const driver = driverFor(db);
  let full = false;
  const host = createSqliteWorkerHost({
    workerId: "worker",
    epoch: active,
    channelTransport: {
      open(name, receive) {
        channels.set(name, receive);
        return {
          post(data) {
            messages.push(data);
          },
          close() {
            channels.delete(name);
          },
        };
      },
    },
    async openDatabase() {
      return {
        driver: {
          ...driver,
          transaction<T>(body: () => T) {
            const run = driver.transaction(body);
            return () => {
              if (full) {
                writes++;
                throw new DOMException("disk full", "QuotaExceededError");
              }
              return run();
            };
          },
        },
        close: () => db.close(),
      };
    },
    async cleanupQuota() {
      cleanups++;
    },
    postToOwner: (message) => toOwner.push(message),
  });
  try {
    expect(await host.start()).toBe(true);
    full = true;
    channels.get("codecast-sqlite-channel:v116:a1:g1:to:worker")?.({
      type: "request",
      id: "request",
      replyTo: "peer",
      epochId: id,
      principal: "A",
      op: "flushBatch",
      payload: { conversations: [] },
    });
    await host.close();
    expect(cleanups).toBe(1);
    expect(writes).toBe(2);
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: "response",
        ok: false,
        code: "quota-exceeded",
        epochId: id,
      }),
    );
    expect(toOwner).toContainEqual({
      type: "quota-exceeded",
      workerId: "worker",
      epochId: id,
    });
  } finally {
    await host.close();
  }
});

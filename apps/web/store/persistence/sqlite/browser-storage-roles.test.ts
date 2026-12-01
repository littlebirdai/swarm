import { expect, test } from "bun:test";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { applyWarmSpareRole } from "../../../lib/windowRole";
import { replaceGlobals } from "../../../test-helpers/globals";
import {
  AUTH_JWT_STORAGE_KEY,
  issueFakeToken,
  mapStorage,
} from "../../__tests__/fixtures/fakeAuthToken";
import { _reopenForTests, db } from "../db";
import {
  createFakeLockAdapter,
  patch,
  waitUntil,
} from "./__tests__/worker-testkit";
import type { SqliteWorkerCacheClient } from "./worker-client";

async function browserStorage(label: string, role: object, opfs: boolean) {
  const window = Object.assign(new EventTarget(), {
    __CODECAST_ELECTRON__: role,
  });
  const storage = mapStorage();
  storage.setItem(AUTH_JWT_STORAGE_KEY, issueFakeToken("userA"));
  const lockNames: string[] = [];
  const messages: unknown[] = [];
  const workers: object[] = [];
  const locks = createFakeLockAdapter();
  Object.assign(window, {
    BroadcastChannel: class extends EventTarget {
      postMessage(message: unknown) {
        messages.push(message);
      }
      close() {}
    },
  });
  const restore = replaceGlobals({
    window,
    localStorage: storage,
    navigator: {
      locks: {
        request(
          name: string,
          { signal }: { signal: AbortSignal },
          callback: () => Promise<void>,
        ) {
          lockNames.push(name);
          return locks.request(name, signal, callback);
        },
      },
      storage: opfs
        ? { getDirectory: async () => ({ async *entries() {} }) }
        : undefined,
    },
    Worker: class {
      constructor() {
        workers.push(this);
      }
      postMessage() {}
      terminate() {}
    },
  });
  await _reopenForTests({ indexedDB: new IDBFactory(), IDBKeyRange });
  const specifier = `./storage?role=${label}`;
  const { getSqliteCacheStorage } = (await import(
    specifier
  )) as typeof import("./storage");
  const client = getSqliteCacheStorage() as SqliteWorkerCacheClient;
  return {
    client,
    lockNames,
    messages,
    workers,
    async close() {
      await client.close();
      db.close();
      restore();
    },
  };
}

test.each([
  "isPaletteWindow",
  "isPeopleWindow",
  "isCallPanelWindow",
  "isAgentDockWindow",
])("%s discovers a worker without requesting the epoch lock", async (role) => {
  const h = await browserStorage(role, { [role]: true }, true);
  try {
    const boot = h.client.loadCache(["sessions"]);
    const discovered = () =>
      h.messages.some(
        (message) => (message as { type?: string }).type === "discover",
      );
    await waitUntil(() => discovered() || h.workers.length > 0);
    expect(discovered()).toBe(true);
    expect(
      h.lockNames.some((name) => name.startsWith("codecast-sqlite-lock:")),
    ).toBe(false);
    expect(h.workers).toHaveLength(0);
    await h.client.close();
    await boot;
  } finally {
    await h.close();
  }
});

test("the browser warm spare cannot read or write until the shell claims it", async () => {
  const h = await browserStorage("spare", { isWarmSpare: true }, false);
  try {
    const row = { _id: "before", updated_at: Date.now() };
    h.client.writePatches([patch("sessions", row._id)], {
      sessions: { before: row },
    });
    expect(await h.client.loadCache(["sessions"])).toBeNull();
    expect(h.lockNames).toEqual([]);
    expect(await db.meta.get("cacheOwner")).toBeUndefined();
    applyWarmSpareRole(false);
    expect(await h.client.loadCache(["sessions"])).toBeNull();
    expect((await db.meta.get("cacheOwner"))?.value?.principal).toBe("userA");
    h.client.writePatches([patch("sessions", row._id)], {
      sessions: { before: row },
    });
    expect(await h.client.loadCache(["sessions"])).toEqual({
      sessions: { before: row },
    });
  } finally {
    await h.close();
  }
});

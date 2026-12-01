import {
  installSignedInPrincipal,
  TEST_PRINCIPAL,
} from "../../__tests__/fixtures/signedInPrincipal";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { authPrincipal } from "../../../lib/authPrincipal";
import {
  AUTH_JWT_STORAGE_KEY,
  issueFakeToken,
  mapStorage,
} from "../../__tests__/fixtures/fakeAuthToken";
import { replaceGlobals } from "../../../test-helpers/globals";
import { _reopenForTests, db } from "../db";
import { createIdbJournalBridge } from "./journal-bridge";
import {
  clientOptions,
  removeTempDirs,
  tempDir,
} from "./__tests__/client-harness";
import { createSqliteWorkerClient } from "./worker-client";

let savedJwt: string | null = null;
let activeIdb: IDBFactory;
const hadWindow = "window" in globalThis;

beforeAll(() => {
  installSignedInPrincipal(TEST_PRINCIPAL);
  if (!hadWindow) {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        addEventListener: () => {},
        removeEventListener: () => {},
      },
    });
  }
});

afterAll(() => {
  if (!hadWindow) Reflect.deleteProperty(globalThis, "window");
});

beforeEach(async () => {
  installSignedInPrincipal("userA");
  savedJwt = localStorage.getItem(AUTH_JWT_STORAGE_KEY);
  activeIdb = new IDBFactory();
  await _reopenForTests({ indexedDB: activeIdb, IDBKeyRange });
  authPrincipal.check();
});

afterEach(() => {
  if (savedJwt === null) localStorage.removeItem(AUTH_JWT_STORAGE_KEY);
  else localStorage.setItem(AUTH_JWT_STORAGE_KEY, savedJwt);
  authPrincipal.check();
});

async function setOwner(
  bridge: ReturnType<typeof createIdbJournalBridge>,
  principal: string,
) {
  await bridge.owner.update(new AbortController().signal, (record) => ({
    record: { principal, accountEpoch: (record?.accountEpoch ?? 0) + 1 },
    removeOtherAccounts: true,
  }));
}

describe("createIdbJournalBridge", () => {
  test("preserves the durable owner, outbox and pendingEntries across journal loads", async () => {
    const bridge = createIdbJournalBridge();
    await setOwner(bridge, "userA");
    const sid = "a".repeat(32);
    const locks = [
      {
        key: `conversations:${sid}:title`,
        storeKey: "conversations",
        recordId: sid,
        field: "title",
        ts: 100,
        value: "Renamed",
        prior: "Original",
        hadPrior: true,
        lock: "rename.1",
        rowKey: "_id",
        priorLock: { type: "field" as const, value: "Original", ts: 90 },
      },
      {
        key: "sessions:deleted",
        storeKey: "sessions",
        recordId: "deleted",
        field: "",
        ts: 100,
        value: undefined,
        prior: { _id: "deleted" },
        hadPrior: true,
        membership: "exclude" as const,
        rowKey: "_id",
        index: 0,
      },
    ];

    await bridge.writePendingEntries(
      [
        {
          op: "replace",
          path: ["pending", `sessions:${sid}`],
          value: { type: "include" },
        },
      ],
      { [`sessions:${sid}`]: { type: "include" } },
    );
    await bridge.enqueueDispatch({
      id: "outbox-1",
      action: "sendMessage",
      args: ["c1", "hello"],
      ts: 100,
      accountId: "userA",
      locks,
      pendingKeys: locks.map(({ key }) => key),
    });

    const ownerRow = await db.meta.get("cacheOwner");
    expect(ownerRow?.value?.principal).toBe("userA");

    const loaded = await bridge.loadJournalKeys(["pending"], {}, "userA");
    expect(loaded.pending).toEqual({
      [`sessions:${sid}`]: { type: "include" },
    });
    expect(await bridge.loadOutbox()).toEqual([
      expect.objectContaining({
        locks,
        pendingKeys: locks.map(({ key }) => key),
      }),
    ]);
  });

  test("refuses and purges account A pendingEntries when account B boots without context.currentUser", async () => {
    const bridge = createIdbJournalBridge();
    await setOwner(bridge, "userA");
    const sid = "b".repeat(32);

    await bridge.writePendingEntries(
      [
        {
          op: "replace",
          path: ["pending", `sessions:${sid}`],
          value: { type: "include" },
        },
      ],
      { [`sessions:${sid}`]: { type: "include" } },
    );
    expect(await db.pendingEntries.count()).toBe(1);

    await _reopenForTests({ indexedDB: activeIdb, IDBKeyRange });
    installSignedInPrincipal("userB");
    authPrincipal.check();

    expect(await bridge.loadJournalKeys(["pending"], {}, "userB")).toEqual({});
    expect(await db.pendingEntries.count()).toBe(1);
    await setOwner(bridge, "userB");
    expect(await db.pendingEntries.count()).toBe(0);
    expect((await db.meta.get("cacheOwner"))?.value).toEqual({
      principal: "userB",
      accountEpoch: 2,
    });
  });

  test("expires old exclude tombstones when loading journal keys", async () => {
    const bridge = createIdbJournalBridge();
    await setOwner(bridge, "userA");
    const staleSid = "c".repeat(32);
    const freshSid = "d".repeat(32);
    const pending = {
      [`sessions:${staleSid}`]: { type: "exclude", ts: 1 },
      [`sessions:${freshSid}`]: {
        type: "exclude",
        ts: Date.now() - 1000,
      },
    };

    await bridge.writePendingEntries(
      [{ op: "replace", path: ["pending"], value: pending }],
      pending,
    );

    const loaded = await bridge.loadJournalKeys(["pending"], {}, "userA");
    expect(loaded.pending).toEqual({
      [`sessions:${freshSid}`]: pending[`sessions:${freshSid}`],
    });
  });
});

test("a pending replacement writes only changed rows for the active account", async () => {
  const bridge = createIdbJournalBridge();
  await setOwner(bridge, "userA");
  const include = { type: "include" as const };
  const changed = { type: "field" as const, value: "Renamed", ts: 100 };
  await db.pendingEntries.bulkPut([
    { key: "sessions:kept", accountId: "userA", value: include },
    { key: "sessions:edited", accountId: "userA", value: include },
    { key: "sessions:removed", accountId: "userA", value: include },
    { key: "sessions:foreign", accountId: "userB", value: include },
    { key: "sessions:now-owned", accountId: "userB", value: include },
  ]);
  const writes = spyOn(db.pendingEntries, "bulkPut");
  try {
    await bridge.writePendingEntries([{ op: "replace", path: ["pending"] }], {
      "sessions:kept": { ...include },
      "sessions:edited": changed,
      "sessions:now-owned": { ...include },
    });
    expect(writes.mock.calls.map(([rows]) => rows)).toEqual([
      [
        { key: "sessions:edited", accountId: "userA", value: changed },
        { key: "sessions:now-owned", accountId: "userA", value: include },
      ],
    ]);
    expect(await db.pendingEntries.get("sessions:removed")).toBeUndefined();
    expect(await db.pendingEntries.get("sessions:foreign")).toMatchObject({
      accountId: "userB",
    });
  } finally {
    writes.mockRestore();
  }
});

test("pending writes wait for the same owner's durable stamp and drop on account change", async () => {
  const health: unknown[] = [];
  const bridge = createIdbJournalBridge((error) => health.push(error));
  await setOwner(bridge, "userB");
  const key = "sessions:row";
  const pending = { [key]: { type: "include" } };
  const change = [
    { op: "add", path: ["pending", key], value: pending[key] },
  ] as const;
  await bridge.writePendingEntries(change, pending);
  expect(await db.pendingEntries.count()).toBe(0);
  expect(health.at(-1)).toBeInstanceOf(Error);
  await setOwner(bridge, "userA");
  await bridge.retryWrites?.();
  expect(await db.pendingEntries.get(key)).toMatchObject({
    key,
    accountId: "userA",
  });
  expect(health.at(-1)).toBeNull();
  await setOwner(bridge, "userB");
  await bridge.writePendingEntries(change, pending);
  installSignedInPrincipal("userB");
  authPrincipal.check();
  await bridge.retryWrites?.();
  expect(await db.pendingEntries.count()).toBe(0);
});

test("the retry queue saves only the last value of a pending key and protects queued rows", async () => {
  const bridge = createIdbJournalBridge();
  const key = "sessions:draft";
  const changes = [{ op: "replace" as const, path: ["pending", key] }];
  const first = { type: "include" as const };
  const latest = { type: "exclude" as const, expiresAt: Date.now() + 60_000 };
  const writes = spyOn(db.pendingEntries, "put");
  try {
    await bridge.writePendingEntries(changes, { [key]: first });
    await bridge.enqueueDispatch({
      id: "outbox-retry",
      action: "patchConversation",
      args: ["conversation"],
      ts: 1,
      pendingKeys: ["conversations:another-draft"],
    });
    await bridge.writePendingEntries(changes, { [key]: latest });
    expect(bridge.retryProtectedKeys?.("userB")).toEqual([]);
    expect(bridge.retryProtectedKeys?.("userA")).toEqual([
      "conversations:another-draft",
      key,
    ]);
    await setOwner(bridge, "userA");
    await bridge.retryWrites?.();
    expect(writes.mock.calls).toEqual([
      [{ key, accountId: "userA", value: latest }],
    ]);
    expect(await bridge.loadOutbox()).toHaveLength(1);
  } finally {
    writes.mockRestore();
  }
});

test("a confirmed owner read finishes an unreadable-token pending message sweep", async () => {
  const bridge = createIdbJournalBridge();
  const storage = mapStorage();
  const getItem = storage.getItem;
  let unreadable = false;
  storage.getItem = (key) => {
    if (unreadable && key === AUTH_JWT_STORAGE_KEY)
      throw new DOMException("Denied", "SecurityError");
    return getItem(key);
  };
  const restore = replaceGlobals({ localStorage: storage });
  const client = createSqliteWorkerClient(
    clientOptions(tempDir("pending-sweep-"), {
      auth: authPrincipal,
      journal: bridge,
      opfsSupported: () => false,
    }),
  );
  const oldKey = "cast-pending-input:v2:userA:old";
  const keptKey = "cast-pending-input:v2:userB:kept";
  try {
    storage.setItem(AUTH_JWT_STORAGE_KEY, issueFakeToken("userB"));
    storage.setItem(oldKey, "{}");
    storage.setItem(keptKey, "{}");
    await setOwner(bridge, "userB");
    unreadable = true;
    bridge.sweepPendingInput?.();
    expect(storage.getItem(oldKey)).toBe("{}");
    expect(storage.getItem(keptKey)).toBe("{}");

    unreadable = false;
    await client.loadCache(["sessions"]);
    expect(client.isMemoryFallback()).toBe(true);
    expect(storage.getItem(oldKey)).toBeNull();
    expect(storage.getItem(keptKey)).toBe("{}");
  } finally {
    await client.close();
    restore();
    removeTempDirs();
  }
});

test("the browser journal keeps retry timers stopped before a client attaches", async () => {
  const specifier = "./storage?cold-journal";
  const storage = (await import(specifier)) as typeof import("./storage");
  const journal = storage.getSqliteJournal();
  const timers = spyOn(globalThis, "setTimeout");
  try {
    expect(
      await journal.enqueueDispatch({
        id: "cold",
        action: "startShip",
        accountId: "userA",
        args: [],
        ts: 1,
      }),
    ).toEqual({ persisted: false });
    expect(timers.mock.calls.some(([, delay]) => delay === 1000)).toBe(false);
  } finally {
    timers.mockRestore();
  }
});

test("protected keys combine the active account's durable patches, locks and queued writes", async () => {
  const bridge = createIdbJournalBridge();
  await setOwner(bridge, "userA");
  await db.dispatchOutbox.bulkPut([
    {
      id: "saved",
      action: "startShip",
      args: [],
      ts: 1,
      accountId: "userA",
      patches: [
        { op: "add", path: ["shipTargets", "repo:saved"] },
        { op: "remove", path: ["shipTargets", "repo:deleted"] },
      ],
    },
    {
      id: "foreign",
      action: "startShip",
      args: [],
      ts: 1,
      accountId: "userB",
      pendingKeys: ["shipTargets:foreign"],
    },
  ]);
  await db.pendingEntries.bulkPut([
    {
      key: "shipTargets:repo:locked:status",
      accountId: "userA",
      value: { type: "field" },
    },
    {
      key: "shipTargets:expired",
      accountId: "userA",
      value: { type: "exclude", ts: 1 },
    },
    {
      key: "shipTargets:foreign-lock",
      accountId: "userB",
      value: { type: "include" },
    },
  ]);
  bridge.setRetryEligible?.(false);
  const fail = () => {
    throw new Error("Outbox write failed");
  };
  db.dispatchOutbox.hook("creating").subscribe(fail);
  try {
    expect(
      await bridge.enqueueDispatch({
        id: "queued",
        action: "startShip",
        args: [],
        ts: 2,
        accountId: "userA",
        pendingKeys: ["shipTargets:repo:queued"],
      }),
    ).toEqual({ persisted: false });
    expect(await bridge.readProtectedKeys("userA")).toEqual(
      new Set([
        "shipTargets:repo:saved",
        "shipTargets:repo:locked",
        "shipTargets:repo:queued",
      ]),
    );
    installSignedInPrincipal("userB");
    authPrincipal.check();
    expect(await bridge.readProtectedKeys("userA")).toEqual(new Set());
    expect(await bridge.readProtectedKeys("userB")).toEqual(new Set());
  } finally {
    db.dispatchOutbox.hook("creating").unsubscribe(fail);
    await bridge.retryWrites?.();
  }
});

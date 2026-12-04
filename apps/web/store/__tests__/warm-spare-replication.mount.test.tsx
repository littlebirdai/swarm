import { expect, test } from "bun:test";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { replaceGlobals } from "../../test-helpers/globals";
import { AUTH_JWT_STORAGE_KEY, issueFakeToken } from "./fixtures/fakeAuthToken";
import { session } from "./bucketFixtures";

test("claim starts hydration, replication, and badge reporting, and sign-out clears the badge", async () => {
  const dom = new JSDOM("<div id='root'></div>", {
    url: "https://swarm.littlebird.ai/inbox",
  });
  const { window } = dom;
  let pushRole!: (role: { spare?: boolean }) => void;
  const badgeCounts: number[] = [];
  Object.assign(window, {
    __SWARM_ELECTRON__: {
      isWarmSpare: true,
      onWindowRole: (cb: typeof pushRole) => {
        pushRole = cb;
      },
      setBadgeCount: async (count: number) => {
        badgeCounts.push(count);
      },
    },
  });
  window.localStorage.setItem(AUTH_JWT_STORAGE_KEY, issueFakeToken("userA"));
  const channels: string[] = [];
  const locks: string[] = [];
  const restore = replaceGlobals({
    window,
    document: window.document,
    navigator: {
      userAgent: window.navigator.userAgent,
      locks: {
        request: (
          name: string,
          _options: unknown,
          grant: () => Promise<void>,
        ) => {
          locks.push(name);
          return Promise.resolve().then(grant);
        },
      },
    },
    localStorage: window.localStorage,
    indexedDB: new IDBFactory(),
    IDBKeyRange,
    IS_REACT_ACT_ENVIRONMENT: true,
    BroadcastChannel: class extends EventTarget {
      constructor(name: string) {
        super();
        channels.push(name);
      }
      postMessage() {}
      close() {}
    },
  });

  const { act } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { db } = await import("../persistence/db");
  const { cacheStorage } = await import("../idb-cache");
  const hydration = await import("../persistence/hydration");
  const { installWindowRoleTracker } = await import("../../lib/desktop");
  const { useInboxStore, rebootPersistence, __inboxStoreWindowBindings } =
    await import("../inboxStore");
  const { useIsSyncHost, useSyncReplication } =
    await import("../../hooks/use-sync-role");
  const { replicationChannelName, replicationLockName } =
    await import("../storage-transport");
  const { DesktopBadge } = await import("../../components/DesktopBadge");
  const { installAuthPrincipalBoundary } = await import("../principalBoundary");
  const { durableAuthStorage } = await import("../../lib/durableAuthStorage");
  const stopAuthBoundary = installAuthPrincipalBoundary();

  function Feeders() {
    useSyncReplication(true);
    return useIsSyncHost() ? <span>Host feeders</span> : null;
  }

  const container = window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await db.meta.put({ key: "currentUser", value: { _id: "userA" } });
    await db.meta.put({
      key: "cacheOwner",
      value: { principal: "userA", at: 1, reason: "seed" },
    });
    const id = "a".repeat(32);
    const seeded = session(id, {
      session_id: "cached",
      user_id: "userA",
      awaiting_input: true,
    });
    cacheStorage.setHydrating(false);
    cacheStorage.writePatches(
      [{ op: "replace", path: ["sessions"], value: { [id]: seeded } }],
      {
        currentUser: { _id: "userA" },
        sessions: { [id]: seeded },
        pending: {},
      },
    );
    await cacheStorage.flushPersistence();
    locks.length = 0;
    channels.length = 0;
    db.close({ disableAutoOpen: false });

    installWindowRoleTracker();
    await act(async () => {
      root.render(
        <>
          <Feeders />
          <DesktopBadge />
        </>,
      );
    });
    pushRole({ spare: true });
    pushRole({});
    rebootPersistence();
    const epoch = __inboxStoreWindowBindings.get().hydrationEpoch;
    await act(async () => {
      window.document.dispatchEvent(new window.Event("freeze"));
      window.document.dispatchEvent(new window.Event("resume"));
      window.dispatchEvent(new window.Event("pagehide"));
      window.dispatchEvent(new window.Event("pageshow"));
    });
    expect(__inboxStoreWindowBindings.get().hydrationEpoch).toBe(epoch);
    expect(db.isOpen()).toBe(false);
    expect(useInboxStore.getState().clientStateInitialized).toBe(false);
    expect(useInboxStore.getState().sessions).toEqual({});
    expect(container.textContent).toBe("");
    expect(
      channels.some((name) => name.startsWith(replicationChannelName("userA"))),
    ).toBe(false);
    expect(locks).toEqual([]);
    expect(badgeCounts).toEqual([]);

    await act(async () => {
      pushRole({ spare: false });
      const deadline = performance.now() + 2_000;
      while (hydration._hydrating && performance.now() < deadline)
        await Bun.sleep(1);
    });
    expect(hydration._hydrating).toBe(false);
    expect(useInboxStore.getState().clientStateInitialized).toBe(true);
    expect(useInboxStore.getState().sessions[id]).toBeUndefined();
    await act(async () => {
      useInboxStore.setState({ currentUser: { _id: "userA" } } as any);
      useInboxStore
        .getState()
        .syncTable("sessions", [seeded], { isDelta: true });
    });
    expect(channels).toContain(`${replicationChannelName("userA")}:scope`);
    expect(locks).toContain(replicationLockName("userA"));
    expect(container.textContent).toBe("Host feeders");
    expect(badgeCounts).toEqual([0, 1]);

    await act(async () => {
      useInboxStore.setState({ cacheMemoryOnly: false });
    });
    const { isElectedSyncHost } = await import("../sync-replication");
    expect(isElectedSyncHost()).toBe(true);
    locks.length = 0;
    channels.length = 0;
    const { sqliteConnectionChanged, sqliteMayPrepareEmpty } =
      await import("../persistence/sqlite/store-runtime");
    expect(sqliteMayPrepareEmpty()).toBe(true);
    await act(async () => {
      sqliteConnectionChanged({
        kind: "memoryOnly",
        reason: "opfs",
        attachedAccount: null,
        clearPending: false,
        unhealthy: 0,
      });
    });
    expect(useInboxStore.getState().cacheMemoryOnly).toBe(true);
    expect(isElectedSyncHost()).toBe(false);
    expect(sqliteMayPrepareEmpty()).toBe(false);
    expect(
      channels.some((name) => name.startsWith(replicationChannelName("userA"))),
    ).toBe(true);
    expect(locks).not.toContain(replicationLockName("userA"));

    await act(async () => {
      durableAuthStorage.removeItem(AUTH_JWT_STORAGE_KEY);
      await Bun.sleep(20);
    });
    expect(useInboxStore.getState().clientStateInitialized).toBe(false);
    expect(badgeCounts).toEqual([0, 1, 0]);
  } finally {
    await act(async () => {
      root.unmount();
    });
    stopAuthBoundary();
    await cacheStorage.flushPersistence();
    locks.length = 0;
    channels.length = 0;
    db.close();
    closeDomWindow(dom);
    restore();
  }
});

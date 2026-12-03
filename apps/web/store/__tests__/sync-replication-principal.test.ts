import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
  mock,
  spyOn,
} from "bun:test";
import {
  createReplicationFollower,
  createReplicationHost,
  type ReplicationChannel,
  type ReplicationMessage,
  type ReplicationUpdate,
} from "@platform/engine";
import { withCacheEvictions } from "../cache-eviction";
import { waitUntil } from "../persistence/sqlite/__tests__/worker-testkit";
import {
  cacheStorage,
  CACHE_SCHEMA_VERSION,
  scopePersistenceAccount,
} from "../idb-cache";
import { _refreshPersistenceAvailableForTests } from "../persistence/db";
import { _hydrating, setHydrating } from "../persistence/hydration";
import {
  replicationChannelName,
  replicationLockName,
  replicationTransport,
} from "../storage-transport";
import { startSyncReplication, stopSyncReplication } from "../sync-replication";
import { installAuthPrincipalBoundary } from "../principalBoundary";
import {
  attachSqliteStoreClient,
  sqliteCursorState,
  sqliteMayPrepareEmpty,
} from "../persistence/sqlite/store-runtime";
import { useInboxStore } from "../inboxStore";
import { deferredSharedCacheSource } from "../deferred-cache-policy";
import { scopedHostPeer } from "./fixtures/scoped-host-peer";

// Replication is scoped to the account a window acts for: channel and lock
// names carry the principal, so a host and its followers share one account
// by construction and a window that signed in as someone else hears nothing
// from the previous account's host.

describe("replication names", () => {
  it("carry the principal", () => {
    expect(replicationChannelName("userA")).toBe(
      `codecast-replication-v1:${CACHE_SCHEMA_VERSION}:userA`,
    );
    expect(replicationLockName("userA")).toBe(
      `codecast-sync-host:${CACHE_SCHEMA_VERSION}:userA`,
    );
    expect(replicationChannelName("userA")).not.toBe(
      replicationChannelName("userB"),
    );
  });
});

// A BroadcastChannel-like hub: channels with the same name see each other's
// posts, a closed channel neither sends nor receives.
function makeHub() {
  const opened: string[] = [];
  const locks: string[] = [];
  const members = new Map<string, Set<(e: MessageEvent) => void>>();
  class FakeBroadcastChannel {
    private own = new Set<(e: MessageEvent) => void>();
    private closed = false;
    constructor(public name: string) {
      opened.push(name);
    }
    postMessage(data: unknown) {
      if (this.closed) return;
      for (const fn of members.get(this.name) ?? []) {
        if (this.own.has(fn)) continue;
        queueMicrotask(() =>
          fn({ data: structuredClone(data) } as MessageEvent),
        );
      }
    }
    addEventListener(_t: string, fn: (e: MessageEvent) => void) {
      this.own.add(fn);
      if (!members.has(this.name)) members.set(this.name, new Set());
      members.get(this.name)!.add(fn);
    }
    removeEventListener(_t: string, fn: (e: MessageEvent) => void) {
      this.own.delete(fn);
      members.get(this.name)?.delete(fn);
    }
    close() {
      this.closed = true;
      for (const fn of this.own) members.get(this.name)?.delete(fn);
      this.own.clear();
    }
  }
  const lockManager = {
    request: (name: string, _opts: unknown, cb: () => unknown) => {
      locks.push(name);
      return Promise.resolve().then(() => cb());
    },
  };
  return { opened, locks, FakeBroadcastChannel, lockManager };
}

describe("startSyncReplication", () => {
  const g = globalThis as any;
  let saved: Record<string, unknown>;
  let hub: ReturnType<typeof makeHub>;
  let restorePromotion: (() => void) | undefined;

  function preparePromotion() {
    _refreshPersistenceAvailableForTests();
    const hydrating = _hydrating;
    setHydrating(false);
    const wasInitialized = useInboxStore.getState().clientStateInitialized;
    useInboxStore.setState({ clientStateInitialized: true });
    const principal = spyOn(scopePersistenceAccount, "current").mockReturnValue(
      "userA",
    );
    const outbox = spyOn(cacheStorage, "loadOutboxStrict").mockResolvedValue(
      [],
    );
    const replica = spyOn(
      cacheStorage.scopeStorage!,
      "loadReplica",
    ).mockResolvedValue({
      records: { cursors: {}, tombstones: {}, deferred: {} },
      rows: {},
    });
    restorePromotion = () => {
      principal.mockRestore();
      outbox.mockRestore();
      replica.mockRestore();
      useInboxStore.setState({ clientStateInitialized: wasInitialized });
      setHydrating(hydrating);
    };
  }
  beforeEach(() => {
    hub = makeHub();
    saved = {
      window: g.window,
      BroadcastChannel: g.BroadcastChannel,
      navigator: g.navigator,
    };
    g.window = g.window ?? globalThis;
    g.BroadcastChannel = hub.FakeBroadcastChannel;
    g.navigator = { ...(g.navigator ?? {}), locks: hub.lockManager };
  });
  afterEach(() => {
    stopSyncReplication();
    restorePromotion?.();
    restorePromotion = undefined;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete g[k];
      else g[k] = v;
    }
    _refreshPersistenceAvailableForTests();
  });

  it("does nothing for a window with no account", () => {
    const stop = startSyncReplication({ eligible: true, principalId: null });
    expect(hub.opened).toEqual([]);
    expect(hub.locks).toEqual([]);
    expect(useInboxStore.getState().syncRole).toBe("host");
    stop();
  });

  it("opens the account's channel and requests the account's lock", async () => {
    startSyncReplication({ eligible: true, principalId: "userA" });
    await new Promise((r) => setTimeout(r, 0));
    expect(hub.opened).toHaveLength(2);
    expect(hub.opened[0]).toBe(`${replicationChannelName("userA")}:scope`);
    expect(hub.opened[1]).toStartWith(
      `${replicationChannelName("userA")}:scope:`,
    );
    expect(hub.locks).toEqual([replicationLockName("userA")]);
    expect((window as any).__syncReplication().principalId).toBe("userA");
  });

  it("holding the election lock alone does not open the host channels", async () => {
    startSyncReplication({ eligible: true, principalId: "userA" });
    const channel = replicationChannelName("userA");
    expect(hub.opened).not.toContain(channel);
    await Promise.resolve();
    expect(hub.opened).not.toContain(channel);
  });

  it("a window holding the lock while its promotion waits on storage never falls back to solo", async () => {
    let grant!: () => void;
    const granted = new Promise<void>((resolve) => {
      grant = resolve;
    });
    g.navigator.locks = {
      request: (_name: string, _opts: unknown, cb: () => unknown) =>
        granted.then(() => cb()),
    };
    preparePromotion();
    const stalled = spyOn(
      cacheStorage.scopeStorage!,
      "loadReplica",
    ).mockReturnValue(new Promise(() => {}));
    const disk = spyOn(cacheStorage, "loadCache").mockResolvedValue({});
    const peer = scopedHostPeer(replicationChannelName("userA"), "old-host");
    const oldHost = createReplicationHost({
      hostId: "old-host",
      channel: peer.channel,
      getState: () => ({}),
      replicatedKeys: [],
      isCollectionKey: () => false,
      applyUpdates() {},
    });
    const flush = async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };
    try {
      startSyncReplication({ eligible: true, principalId: "userA" });
      await waitUntil(() => g.window.__syncReplication().synced);
      jest.useFakeTimers();
      oldHost.publish([{ key: "sessions", upserts: [] }]);
      await flush();
      oldHost.stop();
      peer.close();
      grant();
      await flush();
      expect(g.window.__syncReplication().holdsLock).toBe(true);
      for (let elapsed = 0; elapsed < 20_000; elapsed += 500) {
        jest.advanceTimersByTime(500);
        await flush();
      }
      expect(g.window.__syncReplication().synced).toBe(false);
      expect(g.window.__syncReplication().elected).toBe(false);
      expect(deferredSharedCacheSource()).not.toBe("disk");
    } finally {
      jest.useRealTimers();
      oldHost.stop();
      peer.close();
      stalled.mockRestore();
      disk.mockRestore();
    }
  });

  it("does not let a solo host prepare an empty cache without election", () => {
    const stopBoundary = installAuthPrincipalBoundary();
    try {
      startSyncReplication({ eligible: false, principalId: "userA" });
      expect(hub.locks).toEqual([]);
      expect(useInboxStore.getState().syncRole).toBe("host");
      expect(useInboxStore.getState().cacheMemoryOnly).toBe(false);
      expect(sqliteCursorState().host).toBe(true);
      expect(sqliteMayPrepareEmpty()).toBe(false);
    } finally {
      stopBoundary();
    }
  });

  it("invalidates cursor backing when election promotes an existing solo host", async () => {
    preparePromotion();
    const invalidateCursor = mock(() => {});
    attachSqliteStoreClient(
      { invalidateCursor, adoptCursor() {}, backCursor() {} },
      async () => [],
    );
    expect(useInboxStore.getState().syncRole).toBe("host");
    startSyncReplication({ eligible: true, principalId: "userA" });
    await waitUntil(() => g.window.__syncReplication().elected);
    expect(invalidateCursor).toHaveBeenCalledTimes(1);
  });

  it("invalidates cursor backing when a solo host joins and leaves a replica", async () => {
    const invalidateCursor = mock(() => {});
    attachSqliteStoreClient(
      { invalidateCursor, adoptCursor() {}, backCursor() {} },
      async () => [],
    );
    const transport = scopedHostPeer(replicationChannelName("userA"), "host");
    const host = createReplicationHost({
      hostId: "host",
      channel: transport.channel,
      getState: () => ({}),
      replicatedKeys: [],
      isCollectionKey: () => false,
      applyUpdates() {},
    });
    try {
      startSyncReplication({ eligible: false, principalId: "userA" });
      await waitUntil(() => useInboxStore.getState().syncRole === "follower");
      expect(invalidateCursor).toHaveBeenCalledTimes(1);
      stopSyncReplication();
      expect(useInboxStore.getState().syncRole).toBe("host");
      expect(invalidateCursor).toHaveBeenCalledTimes(2);
    } finally {
      host.stop();
      transport.close();
    }
  });

  it("broadcasts additions and full-refill removals for covered collection evictions", async () => {
    preparePromotion();
    const name = replicationChannelName("userA");
    const transport = replicationTransport(name, "follower");
    const updates: ReplicationUpdate[] = [];
    const row = { _id: "doc", title: "Document" };
    const state = useInboxStore.getState();
    startSyncReplication({ eligible: true, principalId: "userA" });
    useInboxStore.setState({
      docs: { doc: row },
      docDetails: { doc: row },
      evictedCollections: [],
    } as Partial<typeof state>);
    const follower = createReplicationFollower({
      selfId: "follower",
      channel: transport.channel,
      replicatedKeys: ["evictedCollections"],
      isCollectionKey: () => false,
      applyUpdates: (batch) => {
        updates.push(...batch);
      },
      helloRetryMs: 1,
    });
    try {
      await waitUntil(() => follower.synced());
      updates.length = 0;
      withCacheEvictions(
        [
          { key: "docDetails", id: "doc", observed: row },
          { key: "docs", id: "doc", observed: row },
        ],
        () => {
          state.dropRows("docDetails", ["doc"]);
          state.dropRows("docs", ["doc"]);
        },
      );
      expect(useInboxStore.getState().evictedCollections).toEqual(["docs"]);
      await waitUntil(() =>
        updates.some(
          ({ key, value }) =>
            key === "evictedCollections" &&
            Array.isArray(value) &&
            value.includes("docs"),
        ),
      );
      useInboxStore.getState().syncTable("docs", [row], { isDelta: false });
      await waitUntil(() =>
        updates.some(
          ({ key, value }) =>
            key === "evictedCollections" &&
            Array.isArray(value) &&
            value.length === 0,
        ),
      );
      expect(useInboxStore.getState().evictedCollections).toEqual([]);
    } finally {
      follower.stop();
      transport.close();
    }
  });

  it("stopSyncReplication ends the old account's transport and leaves the window a host", async () => {
    startSyncReplication({ eligible: false, principalId: "userA" });
    stopSyncReplication();
    startSyncReplication({ eligible: false, principalId: "userB" });
    expect(hub.opened.filter((n) => n.endsWith(":scope"))).toEqual([
      `${replicationChannelName("userA")}:scope`,
      `${replicationChannelName("userB")}:scope`,
    ]);
    expect(useInboxStore.getState().syncRole).toBe("host");
  });
});

// Two windows on the engine runtimes: a host for account A, a follower that
// signed in as account B. Distinct channel names mean the follower never
// syncs from A's host, and a late message from A's host after the follower
// re-keyed lands nowhere because its old channel is closed.
describe("host and follower of different accounts", () => {
  function channelFor(
    hub: ReturnType<typeof makeHub>,
    name: string,
  ): {
    channel: ReplicationChannel;
    bc: InstanceType<typeof hub.FakeBroadcastChannel>;
  } {
    const bc = new hub.FakeBroadcastChannel(name);
    return {
      bc,
      channel: {
        post: (msg: ReplicationMessage) => bc.postMessage(msg),
        onMessage: (cb) => {
          const handler = (e: MessageEvent) => cb(e.data);
          bc.addEventListener("message", handler);
          return () => bc.removeEventListener("message", handler);
        },
      },
    };
  }
  const settle = () => new Promise((r) => setTimeout(r, 5));

  it("never sync, and a follower that switches accounts drops the old host's stream", async () => {
    const hub = makeHub();
    const state = { sessions: { s1: { _id: "s1", title: "account A's row" } } };
    const hostA = createReplicationHost({
      hostId: "hostA",
      channel: channelFor(hub, replicationChannelName("userA")).channel,
      getState: () => state,
      replicatedKeys: ["sessions"],
      isCollectionKey: () => true,
      applyUpdates: () => {},
    });
    const appliedB: unknown[] = [];
    const followerB = createReplicationFollower({
      selfId: "winB",
      channel: channelFor(hub, replicationChannelName("userB")).channel,
      replicatedKeys: ["sessions"],
      isCollectionKey: () => true,
      applyUpdates: (u) => appliedB.push(u),
      helloRetryMs: 1,
    });
    await settle();
    expect(followerB.synced()).toBe(false);
    expect(appliedB).toEqual([]);

    // The same window as account A does sync, so the test proves scoping, not a dead harness.
    const appliedA: unknown[] = [];
    const winOnA = channelFor(hub, replicationChannelName("userA"));
    const followerA = createReplicationFollower({
      selfId: "winA",
      channel: winOnA.channel,
      replicatedKeys: ["sessions"],
      isCollectionKey: () => true,
      applyUpdates: (u) => appliedA.push(u),
      helloRetryMs: 1,
    });
    await settle();
    expect(followerA.synced()).toBe(true);
    expect(JSON.stringify(appliedA)).toContain("account A's row");

    // That window signs in as account B: its old channel closes with its follower.
    followerA.stop();
    winOnA.bc.close();
    const before = appliedA.length;
    state.sessions = { s2: { _id: "s2", title: "late row from A" } } as any;
    hostA.tee(
      [{ op: "replace", path: ["sessions"], value: state.sessions }] as any,
      state,
    );
    await settle();
    expect(appliedA.length).toBe(before);
    followerB.stop();
    hostA.stop();
  });
});

// A snapshot is ~100 MB in a real store and every window that receives one
// pays to decode it. It must reach only the window that asked, while the
// live update stream still reaches everyone.
describe("replicationTransport", () => {
  const g = globalThis as any;
  let saved: unknown;
  let hub: ReturnType<typeof makeHub>;
  beforeEach(() => {
    hub = makeHub();
    saved = g.BroadcastChannel;
    g.BroadcastChannel = hub.FakeBroadcastChannel;
  });
  afterEach(() => {
    if (saved === undefined) delete g.BroadcastChannel;
    else g.BroadcastChannel = saved;
  });
  const settle = () => new Promise((r) => setTimeout(r, 5));

  it("delivers a snapshot only to the follower that asked, and updates to all", async () => {
    const name = replicationChannelName("userA");
    const state: any = { sessions: { s1: { _id: "s1", title: "first" } } };
    const hostT = replicationTransport(name, "host");
    const host = createReplicationHost({
      hostId: "host",
      channel: hostT.channel,
      getState: () => state,
      replicatedKeys: ["sessions"],
      isCollectionKey: () => true,
      applyUpdates: () => {},
    });
    const seen: Record<string, ReplicationMessage[]> = { a: [], b: [] };
    const followers = (["a", "b"] as const).map((id) => {
      const t = replicationTransport(name, id);
      t.channel.onMessage((m) => seen[id].push(m));
      return {
        t,
        f: createReplicationFollower({
          selfId: id,
          channel: t.channel,
          replicatedKeys: ["sessions"],
          isCollectionKey: () => true,
          applyUpdates: () => {},
          helloRetryMs: 1000,
        }),
      };
    });
    await settle();
    expect(followers.every(({ f }) => f.synced())).toBe(true);
    const snapshotsTo = (id: string) =>
      seen[id].filter(
        (m) => m.type === "snapshot" || m.type === "snapshotChunk",
      );
    expect(snapshotsTo("a").length).toBeGreaterThan(0);
    expect(snapshotsTo("a").every((m: any) => m.to === "a")).toBe(true);
    expect(snapshotsTo("b").every((m: any) => m.to === "b")).toBe(true);

    state.sessions = { ...state.sessions, s2: { _id: "s2", title: "second" } };
    host.tee(
      [
        { op: "add", path: ["sessions", "s2"], value: state.sessions.s2 },
      ] as any,
      state,
    );
    await settle();
    for (const id of ["a", "b"])
      expect(seen[id].some((m) => m.type === "update")).toBe(true);
    expect(followers.every(({ f }) => f.synced())).toBe(true);

    for (const { t, f } of followers) {
      f.stop();
      t.close();
    }
    host.stop();
    hostT.close();
  });
});

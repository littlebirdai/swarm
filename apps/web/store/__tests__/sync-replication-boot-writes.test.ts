import { registerScopeBootTests } from "./fixtures/scope-boot-tests";
import { installBrowserSqliteWorker } from "../persistence/sqlite/__tests__/browser-worker-globals";
import {
  removeTempDirs,
  tempDir,
} from "../persistence/sqlite/__tests__/client-harness";
import { initialScope } from "../scope-sync-state";
import { registerTimedDocReplicationCases } from "./fixtures/timed-doc-replication-cases";
import { registerArchiveFallbackCases } from "./fixtures/archive-fallback-cases";
import { createSyncBootCacheProbe } from "./fixtures/sync-boot-cache-probe";
import {
  installSignedInPrincipal,
  TEST_PRINCIPAL,
} from "./fixtures/signedInPrincipal";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  jest,
  spyOn,
  test,
} from "bun:test";
import {
  createReplicationFollower,
  createReplicationHost,
  type PlatformStoreInternals,
  type ReplicationMessage,
  type ReplicationUpdate,
} from "@platform/engine";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { SyncReplicationStatus } from "../sync-replication";
import { inboxAuthoritativeFor } from "../inbox-authority";
import { scopedHostPeer } from "./fixtures/scoped-host-peer";

const dom = new JSDOM("", { url: "https://example.test/" });
const globals = globalThis as Record<string, unknown>;
const savedGlobals = {
  window: globals.window,
  document: globals.document,
  navigator: globals.navigator,
};
globals.window = dom.window;
globals.document = dom.window.document;

const worker = installBrowserSqliteWorker(tempDir("scope-boot-"));
const { authPrincipal } = await import("../../lib/authPrincipal");
const { _reopenForTests, db } = await import("../persistence/db");
const hydration = await import("../persistence/hydration");
const { cacheStorage, writePatchesToIDB } = await import("../idb-cache");

const probe = createSyncBootCacheProbe({
  cacheStorage,
  authPrincipal,
  installSignedInPrincipal,
  principal: TEST_PRINCIPAL,
  reopenDb: _reopenForTests,
});
const {
  origWritePatches,
  seedCollection,
  readCollection,
  readDocDetailRefs,
  waitFor,
  openCache,
} = probe;
const getMutations = () => probe.getMutations();
const setMutations = (next?: ReturnType<typeof probe.getMutations>) =>
  probe.setMutations(next);

await openCache();
const { rebootPersistence, useInboxStore } = await import("../inboxStore");
const { replicationChannelName, replicationLockName, replicationTransport } =
  await import("../storage-transport");
const { startSyncReplication, stopSyncReplication } =
  await import("../sync-replication");
await waitFor(() => !hydration._hydrating);

const state = () => useInboxStore.getState();
const sessionId = (n: number) => `k${String(n).padStart(31, "0")}`;
const cachedSessions = () =>
  Array.from({ length: 10 }, (_, i) => ({
    _id: sessionId(i),
    title: `Cached session ${i}`,
    updated_at: Date.now(),
  }));

async function bootCache() {
  rebootPersistence();
  await waitFor(() => !hydration._hydrating);
  useInboxStore.setState({ clientStateInitialized: true });
}

async function drainWrites() {
  await cacheStorage.flushPersistence();
  await db.transaction("r", db.tables, () => db.meta.count());
}

function holdHostLock() {
  const name = replicationLockName(TEST_PRINCIPAL);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const navigator = globalThis.navigator;
  const locks = Object.getOwnPropertyDescriptor(navigator, "locks");
  const existing = navigator.locks;
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      async request(
        requestedName: string,
        options: { signal: AbortSignal },
        grant: () => Promise<void>,
      ) {
        if (requestedName !== name)
          return existing.request(requestedName, options, grant);
        await held;
        if (!options.signal.aborted) await grant();
      },
    },
  });
  cleanups.push(() => {
    release();
    if (locks) Object.defineProperty(navigator, "locks", locks);
    else Reflect.deleteProperty(navigator, "locks");
  });
  return release;
}

const cleanups: Array<() => void> = [];

beforeEach(async () => {
  useInboxStore.setState(useInboxStore.getInitialState(), true);
  await openCache();
});

afterEach(async () => {
  stopSyncReplication();
  for (const cleanup of cleanups.splice(0)) cleanup();
  await drainWrites();
  setMutations(undefined);
});

afterAll(() => {
  db.close();
  worker.restore();
  for (const sqlite of worker.databases) sqlite.close();
  removeTempDirs();
  closeDomWindow(dom);
  for (const [key, value] of Object.entries(savedGlobals)) {
    if (value === undefined) delete globals[key];
    else globals[key] = value;
  }
});

test("durable outbox writes broadcast without a scope watcher or hydration", async () => {
  const { enqueueDispatch, removeDispatch } = await import("../idb-cache");
  const peer = new BroadcastChannel(`codecast-outbox-v1:${TEST_PRINCIPAL}`);
  const received: unknown[] = [];
  peer.addEventListener("message", ({ data }) => received.push(data));
  try {
    const id = "outbox-early";
    const docId = "document";
    await enqueueDispatch({
      id,
      accountId: TEST_PRINCIPAL,
      action: "archiveDoc",
      args: [docId],
      ts: Date.now(),
    });
    await waitFor(() => received.length === 1);
    expect(received[0]).toEqual({
      type: "outboxEnqueued",
      id,
      rowKeys: [`docs:${docId}`],
    });
    await removeDispatch(id, TEST_PRINCIPAL);
    await waitFor(() => received.length === 2);
    expect(received[1]).toEqual({ type: "outboxRetired", id });
  } finally {
    peer.close();
  }
});

registerScopeBootTests({
  bootCache,
  seedCollection,
  readCollection,
  origWritePatches,
  domWindow: dom.window,
  drainWrites,
  globals,
  holdHostLock,
  sessionId,
  startSyncReplication,
  state,
});

function connectHost(
  hostRows: ReturnType<typeof cachedSessions>,
  scopeMachine: Record<string, typeof initialScope> = {},
) {
  const transport = scopedHostPeer(
    replicationChannelName(TEST_PRINCIPAL),
    "previous-host",
  );
  const host = createReplicationHost({
    hostId: "previous-host",
    channel: transport.channel,
    getState: () => ({
      sessions: Object.fromEntries(hostRows.map((row) => [row._id, row])),
      scopeMachine,
    }),
    replicatedKeys: ["sessions", "scopeMachine"],
    isCollectionKey: (key) => key === "sessions",
    applyUpdates: () => {},
  });
  cleanups.push(() => {
    host.stop();
    transport.close();
  });
}

test("a joining follower applies the host snapshot without writing to cache storage", async () => {
  holdHostLock();
  const rows = cachedSessions();
  await seedCollection("sessions", rows);
  await bootCache();
  const hostRows = [{ ...rows[0], title: "From the host" }, ...rows.slice(1)];
  const tombstone = {
    ...initialScope,
    state: "revoked" as const,
    tombstoned: true,
    teamId: "archived-team",
  };
  expect(inboxAuthoritativeFor()).toBeNull();
  const engine = state() as unknown as PlatformStoreInternals;
  engine._setIDBWrite(null);
  state().syncTable(
    "sessions",
    [{ ...rows[0], title: "Early feeder result" }],
    { isDelta: true },
  );
  expect(await engine._seedOutboxProtection?.(async () => [])).toBe(true);
  const solo = sessionId(100);
  const protectedRow = { _id: sessionId(102), updated_at: Date.now() };
  engine._trackOutboxEntry?.("local-write", [`sessions:${protectedRow._id}`]);
  state().syncTable(
    "sessions",
    [{ _id: solo, updated_at: Date.now() }, protectedRow],
    {
      isDelta: true,
    },
  );
  expect(state().sessions[solo]).toBeDefined();
  connectHost(hostRows, { "dir:archived-team": tombstone });
  setMutations([]);
  startSyncReplication({ eligible: true, principalId: TEST_PRINCIPAL });
  await waitFor(() => state().syncRole === "follower");
  expect(state().sessions[solo]).toBeUndefined();
  expect(state().sessions[protectedRow._id]).toMatchObject(protectedRow);
  expect(state().sessions[rows[0]._id]?.title).toBe("From the host");
  expect(state().scopeMachine["dir:archived-team"]).toEqual(tombstone);
  expect(inboxAuthoritativeFor()).toBe(TEST_PRINCIPAL);
  state().syncTable("sessions", [{ ...rows[1], title: "Late feeder result" }], {
    isDelta: true,
  });
  expect(state().sessions[rows[1]._id]?.title).toBe("Late feeder result");
  await drainWrites();

  expect(getMutations()).toEqual([]);
  expect(Object.values(await readCollection("sessions"))).toEqual(rows);
});

test("a follower caches the transcript and navigator for a conversation only it opened", async () => {
  holdHostLock();
  await bootCache();
  connectHost([]);
  startSyncReplication({ eligible: true, principalId: TEST_PRINCIPAL });
  await waitFor(() => state().syncRole === "follower");

  const id = "follower-conversation";
  const message = {
    _id: "follower-message",
    role: "user" as const,
    timestamp: Date.now(),
    content: "Only in this window",
  };
  state().setMessages(id, [message]);
  state().setUserMessages(id, [message]);
  await drainWrites();

  expect(state().syncRole).toBe("follower");
  const loaded = await cacheStorage.loadConversationMessages(id);
  expect(loaded?.messages).toEqual([message]);
  expect(loaded?.userMessages).toEqual([message]);
});

test("promotion adopts disk scope rows before persisting later changes", async () => {
  const closePreviousHost = holdHostLock();
  const rows = cachedSessions();
  await seedCollection("sessions", rows);
  await seedCollection("conversations", rows);
  await bootCache();

  setMutations([]);
  startSyncReplication({ eligible: true, principalId: TEST_PRINCIPAL });
  const changed = { ...rows[0], title: "Updated during the election" };
  state().syncTable("sessions", [changed], { isDelta: true });
  expect(state().sessions[changed._id]?.title).toBe(changed.title);
  await drainWrites();
  const sessionMutations = () =>
    getMutations()?.filter(
      (m) => m.table === "sessions" || m.table === "conversations",
    );
  expect(sessionMutations()).toEqual([]);

  closePreviousHost();
  const getStatus = (
    dom.window as Window & { __syncReplication?: () => SyncReplicationStatus }
  ).__syncReplication;
  await waitFor(() => getStatus?.().elected === true);
  await drainWrites();

  expect(sessionMutations()).toEqual([]);
  expect(Object.values(await readCollection("conversations"))).toEqual(rows);
  expect(Object.values(await readCollection("sessions"))).toEqual(rows);
  expect(state().sessions[changed._id]?.title).toBe(rows[0].title);

  setMutations([]);
  const later = { ...rows[1], title: "Written by the new host" };
  state().syncTable("sessions", [later], { isDelta: true });
  await drainWrites();
  expect(sessionMutations()).toEqual([
    { table: "sessions", type: "put", keys: [] },
  ]);
});

test("boot hydration trims inline doc content and drops expired sessions without write-back churn", async () => {
  const [fresh] = cachedSessions();
  const expired = {
    _id: sessionId(1),
    updated_at: Date.now() - 365 * 86_400_000,
  };
  const thinDoc = { _id: "doc-1", title: "Cached document" };
  await seedCollection("sessions", [fresh, expired]);
  await seedCollection("docs", [{ ...thinDoc, content: "Legacy inline body" }]);
  await origWritePatches(
    [
      {
        op: "replace",
        path: ["clientState"],
        value: { ui: { sidebar_collapsed: true } },
      },
    ],
    { clientState: { ui: { sidebar_collapsed: true } }, pending: {} },
  );
  await cacheStorage.flushPersistence();
  useInboxStore.setState({ clientStateInitialized: true });

  setMutations([]);
  await bootCache();
  await drainWrites();

  expect(state().clientState.ui?.sidebar_collapsed).toBe(true);
  expect(state().sessions[fresh._id]).toEqual(fresh);
  expect(state().sessions[expired._id]).toBeUndefined();
  expect(state().docs[thinDoc._id]).toEqual(thinDoc);
  expect(
    getMutations()?.filter(
      (m) =>
        m.table === "sessions" ||
        m.table === "docs" ||
        m.table === "conversations",
    ),
  ).toEqual([]);
  expect(await readCollection("sessions")).toEqual({ [fresh._id]: fresh });
  expect(await readCollection("docs")).toEqual({ [thinDoc._id]: thinDoc });
});

test.each(["access", "archive", "crawl"] as const)(
  "the elected host deletes a disk-only detail after a follower reports %s",
  async (cause) => {
    const { createDetailInvalidationTransport } =
      await import("../detail-invalidation-transport");
    const { resetDetailInvalidations } = await import("../doc-detail-cache");
    resetDetailInvalidations();
    const release = holdHostLock();
    await bootCache();
    const row = {
      _id: "a".repeat(32),
      workspace: "team:alpha",
      content: "Body on disk only",
      updated_at: Date.now(),
    };
    await seedCollection("docDetails", [row]);
    startSyncReplication({
      eligible: true,
      principalId: TEST_PRINCIPAL,
      detailAuthority: {
        async detail() {
          return cause === "archive" ? { ...row, archived_at: 1 } : null;
        },
        async page(workspace) {
          expect(workspace).toBe(row.workspace);
          return { page: [], isDone: true, continueCursor: "" };
        },
      },
    });
    release();
    await waitFor(() => (dom.window as any).__syncReplication?.().elected);
    const transport = replicationTransport(
      replicationChannelName(TEST_PRINCIPAL),
      "requesting-follower",
    );
    const received = Promise.withResolvers<string[] | undefined>();
    const protocol = createDetailInvalidationTransport({
      selfId: "requesting-follower",
      channel: transport.channel,
      host: () => null,
      current: () => true,
      async verify() {
        return [];
      },
      async deleteDetails() {
        return [];
      },
      apply(ids) {
        received.resolve(ids);
      },
    });
    const follower = createReplicationFollower({
      selfId: "requesting-follower",
      channel: protocol.channel,
      replicatedKeys: ["docDetails"],
      isCollectionKey: () => true,
      onPosition: protocol.onPosition,
      onSnapshot: protocol.onSnapshot,
      applyUpdates(updates: ReplicationUpdate[], origin) {
        for (const update of updates)
          if (update.kind === "authoritativeRemoval" && update.ids)
            protocol.applyRemoval(update.ids, origin);
      },
    });
    try {
      await waitFor(() => follower.synced());
      expect(state().docDetails[row._id]).toBeUndefined();
      expect((await readCollection("docDetails"))[row._id]).toEqual(row);
      protocol.report({
        ids: [row._id],
        cause,
        ...(cause === "crawl" ? { workspace: row.workspace } : {}),
      });
      expect(await received.promise).toEqual([row._id]);
      expect((await readCollection("docDetails"))[row._id]).toBeUndefined();
    } finally {
      follower.stop();
      transport.close();
      stopSyncReplication();
      resetDetailInvalidations();
    }
  },
);

test("the complete crawl compares disk-only details by workspace", async () => {
  const {
    detailReadPosition,
    setDetailInvalidationReporter,
    resetDetailInvalidations,
  } = await import("../doc-detail-cache");
  const { collectCompleteDocCrawlAbsences } =
    await import("../doc-detail-authority");
  const here = {
    _id: "a".repeat(32),
    workspace: "team:alpha",
    content: "Missing",
  };
  const elsewhere = { ...here, _id: "b".repeat(32), workspace: "team:beta" };
  const live = { ...here, _id: "c".repeat(32), content: "Current" };
  await bootCache();
  await seedCollection("docDetails", [here, elsewhere, live]);
  const reported: unknown[] = [];
  setDetailInvalidationReporter((evidence) => {
    reported.push(evidence);
    return true;
  });
  try {
    expect(state().docDetails[here._id]).toBeUndefined();
    expect(state().docs[here._id]).toBeUndefined();
    await collectCompleteDocCrawlAbsences(
      here.workspace,
      new Set([live._id]),
      detailReadPosition(),
    );
    expect(reported).toEqual([
      { ids: [here._id], cause: "crawl", workspace: here.workspace },
    ]);
  } finally {
    resetDetailInvalidations();
  }
});

test("a thin row disappearing during the disk transaction does not cancel a verified deletion", async () => {
  const { persistDetailInvalidation } = await import("../doc-detail-authority");
  const doc = {
    _id: "s".repeat(32),
    title: "Removed during write",
    content: "cached",
  };
  await bootCache();
  await seedCollection("docDetails", [doc]);
  state().syncRecord("docs", doc._id, doc);
  const removal = persistDetailInvalidation([doc._id], () => true);
  state().dropRows("docs", [doc._id]);
  expect(await removal).toEqual([doc._id]);
  expect((await readCollection("docDetails"))[doc._id]).toBeUndefined();
});

test.each(["access", "archive", "crawl"] as const)(
  "a solo window verifies and deletes a disk-only detail after %s",
  async (cause) => {
    const {
      detailReadPosition,
      reportCompleteDocCrawl,
      reportDetailInvalidation,
      resetDetailInvalidations,
    } = await import("../doc-detail-cache");
    resetDetailInvalidations();
    holdHostLock();
    await bootCache();
    const row = {
      _id: "s".repeat(32),
      workspace: "team:alpha",
      content: "Cache only",
      updated_at: Date.now(),
    };
    await seedCollection("docDetails", [row]);
    const verified: string[] = [];
    jest.useFakeTimers();
    try {
      startSyncReplication({
        eligible: false,
        principalId: TEST_PRINCIPAL,
        detailAuthority: {
          async detail(id) {
            verified.push(id);
            return cause === "archive" ? { ...row, archived_at: 1 } : null;
          },
          async page() {
            return { page: [], isDone: true, continueCursor: "" };
          },
        },
      });
      jest.advanceTimersByTime(8001);
    } finally {
      jest.useRealTimers();
    }
    try {
      const role = (dom.window as any).__syncReplication?.();
      expect(role.role).toBe("host");
      expect(role.holdsLock).toBe(false);
      expect(role.synced).toBe(false);
      expect(state().docDetails[row._id]).toBeUndefined();
      setMutations([]);
      if (cause === "crawl")
        await reportCompleteDocCrawl(
          row.workspace,
          new Set(),
          detailReadPosition(),
        );
      else
        expect(reportDetailInvalidation({ ids: [row._id], cause })).toBe(true);
      await waitFor(() =>
        getMutations()!.some(
          (mutation) =>
            mutation.table === "docDetails" &&
            mutation.type === "delete" &&
            mutation.keys.includes(row._id),
        ),
      );
      await drainWrites();
      expect((await readCollection("docDetails"))[row._id]).toBeUndefined();
      expect(verified).toEqual([row._id]);
    } finally {
      stopSyncReplication();
      resetDetailInvalidations();
    }
  },
);

test.each(["elected", "follower", "solo"] as const)(
  "an accepted invalidation reaches the authority when the window becomes %s",
  async (nextRole) => {
    const { reportDetailInvalidation, resetDetailInvalidations } =
      await import("../doc-detail-cache");
    resetDetailInvalidations();
    const releaseLock = holdHostLock();
    await bootCache();
    const row = {
      _id: "t".repeat(32),
      workspace: "team:alpha",
      content: "Body on disk only",
      updated_at: Date.now(),
    };
    await seedCollection("docDetails", [row]);
    setMutations([]);
    const evidence = { cause: "access" as const, ids: [row._id] };
    const oldVerdict = Promise.withResolvers<null>();
    const localReads: string[] = [];
    const hostId = "detail-authority";
    const peer = scopedHostPeer(replicationChannelName(TEST_PRINCIPAL), hostId);
    const messages: Array<
      ReplicationMessage & { detailInvalidation?: { request?: unknown } }
    > = [];
    peer.channel.onMessage((message) => messages.push(message));
    cleanups.push(peer.close);
    const getStatus = () =>
      (
        dom.window as Window & {
          __syncReplication: () => SyncReplicationStatus;
        }
      ).__syncReplication();
    const capability = { version: 1, compatible: true };
    const sendSnapshot = () => {
      const snapshot = {
        type: "snapshot" as const,
        hostId,
        to: getStatus().selfId,
        seq: 0,
        entries: {},
        detailInvalidation: capability,
      };
      peer.channel.post(snapshot);
    };
    const requests = () =>
      messages.flatMap((msg) => msg.detailInvalidation?.request ?? []);
    const hellos = () => messages.filter((msg) => msg.type === "hello").length;
    jest.useFakeTimers();
    try {
      startSyncReplication({
        eligible: nextRole === "elected",
        principalId: TEST_PRINCIPAL,
        detailAuthority: {
          detail(id) {
            localReads.push(id);
            return nextRole !== "solo" && localReads.length === 1
              ? oldVerdict.promise
              : Promise.resolve(null);
          },
          async page() {
            return { page: [row], isDone: true, continueCursor: "" };
          },
        },
      });
      await waitFor(() => hellos() === 1);
      if (nextRole === "solo") {
        sendSnapshot();
        await waitFor(() => getStatus().synced);
        const skippedUpdate = {
          type: "update" as const,
          hostId,
          origin: hostId,
          seq: 2,
          updates: [],
          detailInvalidation: capability,
        };
        const addressed = new BroadcastChannel(
          `${replicationChannelName(TEST_PRINCIPAL)}:scope:${getStatus().selfId}`,
        );
        addressed.postMessage(skippedUpdate);
        addressed.close();
        await waitFor(() => hellos() === 2);
      } else {
        jest.advanceTimersByTime(8000);
      }

      expect(reportDetailInvalidation(evidence)).toBe(true);
      if (nextRole === "solo") {
        await waitFor(() => requests().length === 1);
        expect(localReads).toEqual([]);
        peer.close();
        jest.advanceTimersByTime(8001);
      } else {
        await waitFor(() => localReads.length === 1);
        if (nextRole === "elected") {
          releaseLock();
          await waitFor(() => getStatus().elected);
        } else {
          sendSnapshot();
          await waitFor(() => getStatus().synced);
        }
      }
      jest.useRealTimers();
      if (nextRole === "follower") {
        await waitFor(() => requests().length === 1);
        expect(requests()).toEqual([
          expect.objectContaining({ ...evidence, toHost: hostId }),
        ]);
        oldVerdict.resolve(null);
        await drainWrites();
        expect(localReads).toEqual([row._id]);
        expect((await readCollection("docDetails"))[row._id]).toEqual(row);
      } else {
        await waitFor(
          () => localReads.length === (nextRole === "elected" ? 2 : 1),
        );
        await waitFor(() =>
          getMutations()!.some(
            ({ table, type, keys }) =>
              table === "docDetails" &&
              type === "delete" &&
              keys.includes(row._id),
          ),
        );
        await drainWrites();
        expect((await readCollection("docDetails"))[row._id]).toBeUndefined();
      }
    } finally {
      jest.useRealTimers();
      stopSyncReplication();
      oldVerdict.resolve(null);
      resetDetailInvalidations();
    }
  },
);

test("palette cache hydration skips out-of-scope docDetails", async () => {
  Object.defineProperty(dom.window, "__CODECAST_ELECTRON__", {
    configurable: true,
    value: { isPaletteWindow: true },
  });
  const id = sessionId(42);
  const doc = { _id: id, title: "Cached document", updated_at: Date.now() };
  const details = { ...doc, content: "Full cached body" };
  try {
    await seedCollection("docs", [doc]);
    await seedCollection("docDetails", [details]);
    await bootCache();
    expect(state().docs[id]?.title).toBe(doc.title);
    expect(state().docDetails[id]).toBeUndefined();
    expect((await readCollection("docDetails"))[id]).toEqual(details);
  } finally {
    Reflect.deleteProperty(dom.window, "__CODECAST_ELECTRON__");
  }
});

registerTimedDocReplicationCases({
  window: dom.window as unknown as Window,
  state,
  sessionId,
  seedDocDetails: (rows) => seedCollection("docDetails", rows),
  readDocDetailRefs,
  bootCache,
  drainWrites,
  waitFor,
  holdHostLock,
  startSyncReplication,
  stopSyncReplication,
  replicationTransport,
  replicationChannelName,
  startMutationLog: () => {
    setMutations([]);
  },
  readMutations: () => getMutations(),
});

await registerArchiveFallbackCases({
  seedCollection,
  readCachedDetail: async (id) => (await readCollection("docDetails"))[id],
  bootCache,
  waitFor,
  holdHostLock,
});

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { createReplicationHost } from "@platform/engine";
import { JSDOM } from "jsdom";
import { installBrowserSqliteWorker } from "../persistence/sqlite/__tests__/browser-worker-globals";
import {
  removeTempDirs,
  tempDir,
} from "../persistence/sqlite/__tests__/client-harness";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { createSyncBootCacheProbe } from "./fixtures/sync-boot-cache-probe";
import {
  installSignedInPrincipal,
  TEST_PRINCIPAL,
} from "./fixtures/signedInPrincipal";
import { scopedHostPeer } from "./fixtures/scoped-host-peer";
import type { SyncReplicationStatus } from "../sync-replication";

const dom = new JSDOM("", { url: "https://example.test/conversation/one" });
const globals = globalThis as Record<string, unknown>;
const savedGlobals = {
  window: globals.window,
  document: globals.document,
  navigator: globals.navigator,
};
globals.window = dom.window;
globals.document = dom.window.document;

const worker = installBrowserSqliteWorker(tempDir("follower-promotion-"));
const { authPrincipal } = await import("../../lib/authPrincipal");
const { _reopenForTests, db } = await import("../persistence/db");
const hydration = await import("../persistence/hydration");
const { cacheStorage } = await import("../idb-cache");
const probe = createSyncBootCacheProbe({
  cacheStorage,
  authPrincipal,
  installSignedInPrincipal,
  principal: TEST_PRINCIPAL,
  reopenDb: _reopenForTests,
});
const { seedCollection, readCollection, waitFor, openCache } = probe;
await openCache();
const { rebootPersistence, useInboxStore } = await import("../inboxStore");
const { replicationChannelName, replicationLockName } =
  await import("../storage-transport");
const { startSyncReplication, stopSyncReplication } =
  await import("../sync-replication");
const { claimKeyGroups } = await import("../follower-demand");
await waitFor(() => !hydration._hydrating);

const state = () => useInboxStore.getState();
const id = (n: number) => `p${String(n).padStart(31, "0")}`;
const rows = (prefix: string) =>
  Array.from({ length: 3 }, (_, n) => ({
    _id: id(n),
    title: `${prefix} ${n}`,
    updated_at: 1_000 + n,
  }));
const status = () =>
  (
    dom.window as unknown as { __syncReplication: () => SyncReplicationStatus }
  ).__syncReplication();
const cleanups: Array<() => void> = [];

function holdHostLock() {
  const name = replicationLockName(TEST_PRINCIPAL);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const navigator = globalThis.navigator;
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
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: existing,
    });
  });
  return release;
}

function connectHost(hostState: Record<string, Record<string, unknown>>) {
  const peer = scopedHostPeer(
    replicationChannelName(TEST_PRINCIPAL),
    "previous-host",
  );
  const host = createReplicationHost({
    hostId: "previous-host",
    channel: peer.channel,
    getState: () => hostState,
    replicatedKeys: Object.keys(hostState),
    isCollectionKey: () => true,
    applyUpdates: () => {},
  });
  const close = () => {
    host.stop();
    peer.close();
  };
  cleanups.push(close);
  return close;
}

beforeEach(async () => {
  useInboxStore.setState(useInboxStore.getInitialState(), true);
  await openCache();
});

afterEach(async () => {
  stopSyncReplication();
  for (const cleanup of cleanups.splice(0)) cleanup();
  await cacheStorage.flushPersistence();
  probe.setMutations(undefined);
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

test("a follower promoted to host restores the collections it released from disk without rewriting them", async () => {
  const releaseLock = holdHostLock();
  const sessions = rows("Session");
  const opsEvents = rows("Ops event");
  const trialCards = rows("Trial card");
  await seedCollection("sessions", sessions);
  await seedCollection("opsEvents", opsEvents);
  await seedCollection("trialCards", trialCards);
  rebootPersistence();
  await waitFor(() => !hydration._hydrating);
  useInboxStore.setState({ clientStateInitialized: true });
  expect(Object.keys(state().opsEvents)).toHaveLength(3);

  const closeHost = connectHost({
    sessions: Object.fromEntries(sessions.map((row) => [row._id, row])),
    opsEvents: Object.fromEntries(opsEvents.map((row) => [row._id, row])),
  });
  probe.setMutations([]);
  startSyncReplication({ eligible: true, principalId: TEST_PRINCIPAL });
  await waitFor(() => status().synced);

  expect(state().syncRole).toBe("follower");
  expect(Object.keys(state().sessions)).toHaveLength(3);
  expect(state().opsEvents).toEqual({});
  expect(state().trialCards).toEqual({});

  const releaseOps = claimKeyGroups(["ops"]);
  await waitFor(() => Object.keys(state().opsEvents).length === 3);
  expect(state().trialCards).toEqual({});
  releaseOps();

  closeHost();
  releaseLock();
  await waitFor(() => status().elected);
  await cacheStorage.flushPersistence();

  expect(state().syncRole).toBe("host");
  expect(Object.values(state().trialCards)).toEqual(trialCards);
  expect(Object.values(state().opsEvents)).toEqual(opsEvents);
  expect(
    probe
      .getMutations()
      ?.filter(({ table }) => ["opsEvents", "trialCards"].includes(table)),
  ).toEqual([]);
  expect(Object.values(await readCollection("trialCards"))).toEqual(trialCards);
  expect(Object.values(await readCollection("opsEvents"))).toEqual(opsEvents);
});

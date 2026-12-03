import { afterEach, expect, test } from "bun:test";
import type {
  ReplicationChannel,
  ReplicationMessage,
  ReplicationUpdate,
} from "@platform/engine";
import { REPLICATED_STORE_KEYS } from "../clientSyncRegistry";
import {
  scopedFollowerChannel,
  scopedHostChannel,
  type DemandSnapshot,
} from "../desktop-panel-transport";
import { claimKeyGroups, createFollowerDemand } from "../follower-demand";
import {
  evictFollowerKeys,
  keyHasPendingProtection,
} from "../follower-key-residency";
import { useInboxStore } from "../inboxStore";
import { scopeRecordFixture } from "../../test-helpers/scope-replay-fixtures";
import {
  keysForGroups,
  routeKeyGroups,
  type ReplicationKeyGroup,
} from "../replication-key-groups";
import { replicationTransport } from "../storage-transport";
import {
  applyUpdatesToStore,
  demandSnapshotFor,
  replicationFollowerFor,
  replicationHostFor,
} from "../sync-replication";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  useInboxStore.setState(useInboxStore.getInitialState(), true);
});

async function until(condition: () => boolean) {
  for (let i = 0; i < 400 && !condition(); i++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  expect(condition()).toBe(true);
}

const cid = (id: string) => id.padEnd(32, "0");

const row = (id: string, title: string) => ({
  _id: id,
  title,
  updated_at: 1,
});

function startHost(name: string, hostId: string, state: Record<string, any>) {
  const base = replicationTransport(name, hostId);
  const scoped = scopedHostChannel(name, hostId, base.channel);
  scoped.activate();
  const hellos: string[][] = [];
  const channel: ReplicationChannel = {
    post: scoped.channel.post,
    onMessage: (callback) =>
      scoped.channel.onMessage((message) => {
        if (message.type === "hello" && "keys" in message)
          hellos.push([...(message.keys as string[])]);
        callback(message);
      }),
  };
  const host = replicationHostFor(hostId, channel, () => state);
  scoped.serveDemand((keys) => demandSnapshotFor(host, () => state, keys));
  const stop = () => {
    host.stop();
    scoped.close();
    base.close();
  };
  cleanups.push(stop);
  return { host, hellos, stop };
}

function startFollower(name: string, path: string) {
  const wire: string[] = [];
  const deltas: DemandSnapshot[] = [];
  const synced = { value: false };
  const demand = createFollowerDemand({
    initial: routeKeyGroups(path),
    announce: () => transport.demand(),
    evict: evictFollowerKeys,
    protects: keyHasPendingProtection,
    graceMs: 20,
  });
  const transport = scopedFollowerChannel(
    name,
    "full-window",
    () => demand.wanted(),
    () => replicationTransport(name, "full-window"),
    (message) => {
      deltas.push(message);
      applyUpdatesToStore(message.updates);
    },
  );
  const record = (message: ReplicationMessage) => {
    const updates: ReplicationUpdate[] =
      message.type === "update" || message.type === "snapshotChunk"
        ? message.updates
        : [];
    wire.push(...updates.map(({ key }) => key));
  };
  const channel: ReplicationChannel = {
    post: transport.channel.post,
    onMessage: (callback) =>
      transport.channel.onMessage((message) => {
        record(message);
        callback(message);
      }),
  };
  const follower = replicationFollowerFor(
    "full-window",
    channel,
    (ready) => {
      synced.value = ready;
      if (ready) demand.follow();
    },
    undefined,
    () => demand.wanted(),
  );
  cleanups.push(() => {
    follower.stop();
    demand.stop();
    transport.close();
  });
  return { demand, wire, deltas, synced };
}

function hostState() {
  return {
    sessions: { s1: row("s1", "Session") },
    taskComments: { [cid("c1")]: row(cid("c1"), "Comment") },
    opsEvents: { [cid("e1")]: row(cid("e1"), "Ops event") },
  };
}

test("a full follower joins with its route's keys and ignores updates to other keys", async () => {
  const name = `on-demand-join-${crypto.randomUUID()}`;
  const state = hostState();
  const { host, hellos } = startHost(name, "host", state);
  const follower = startFollower(name, "/conversation/one");
  await until(() => follower.synced.value);

  expect(hellos).toHaveLength(1);
  expect(hellos[0].length).toBe(87);
  expect(hellos[0].length).toBeLessThan(REPLICATED_STORE_KEYS.length);
  expect(new Set(follower.wire)).toEqual(new Set(["sessions"]));
  expect(useInboxStore.getState().sessions.s1?.title).toBe("Session");
  expect(useInboxStore.getState().taskComments).toEqual({});

  host.publish([
    { key: "opsEvents", upserts: [row(cid("e2"), "Hidden ops event")] },
    { key: "sessions", upserts: [row("s2", "Live session")] },
  ]);
  await until(() => !!useInboxStore.getState().sessions.s2);
  expect(follower.wire).not.toContain("opsEvents");
  expect(useInboxStore.getState().opsEvents).toEqual({});
});

test("a demanded group arrives as a delta of only its keys and then stays live", async () => {
  const name = `on-demand-delta-${crypto.randomUUID()}`;
  const state = hostState();
  const { host } = startHost(name, "host", state);
  const follower = startFollower(name, "/conversation/one");
  await until(() => follower.synced.value);

  const release = claimKeyGroups(["work"]);
  cleanups.push(release);
  await until(() => follower.deltas.length === 1);
  expect([...follower.deltas[0].keys].sort()).toEqual(
    routeDelta("/conversation/one", ["work"]),
  );
  expect(useInboxStore.getState().taskComments[cid("c1")]?.title).toBe(
    "Comment",
  );

  host.publish([
    { key: "taskComments", upserts: [row(cid("c2"), "Live comment")] },
  ]);
  await until(() => !!useInboxStore.getState().taskComments[cid("c2")]);
  expect(follower.deltas).toHaveLength(1);
});

test("releasing a group stops its broadcasts and evicts it from the follower", async () => {
  const name = `on-demand-release-${crypto.randomUUID()}`;
  const state = hostState();
  const { host } = startHost(name, "host", state);
  const follower = startFollower(name, "/conversation/one");
  await until(() => follower.synced.value);
  const release = claimKeyGroups(["work"]);
  await until(() => !!useInboxStore.getState().taskComments[cid("c1")]);

  release();
  await until(() => !follower.demand.wanted().has("taskComments"));
  expect(useInboxStore.getState().taskComments).toEqual({});
  follower.wire.length = 0;

  host.publish([
    { key: "taskComments", upserts: [row(cid("c3"), "After release")] },
    { key: "sessions", upserts: [row("s3", "Marker")] },
  ]);
  await until(() => !!useInboxStore.getState().sessions.s3);
  expect(follower.wire).not.toContain("taskComments");
  expect(useInboxStore.getState().taskComments).toEqual({});
});

test("a follower re-announces its current keys to a host that replaced the old one", async () => {
  const name = `on-demand-rejoin-${crypto.randomUUID()}`;
  const first = startHost(name, "first", hostState());
  const follower = startFollower(name, "/conversation/one");
  await until(() => follower.synced.value);
  cleanups.push(claimKeyGroups(["ops"]));
  await until(() => !!useInboxStore.getState().opsEvents[cid("e1")]);

  first.stop();
  const replacement = startHost(name, "replacement", {
    ...hostState(),
    opsEvents: { [cid("e9")]: row(cid("e9"), "From the new host") },
  });
  await until(() => replacement.hellos.length === 1);
  expect(replacement.hellos[0]).toContain("opsEvents");
  expect(replacement.hellos[0]).not.toContain("taskComments");
  await until(() => !!useInboxStore.getState().opsEvents[cid("e9")]);
});

function routeDelta(path: string, groups: readonly ReplicationKeyGroup[]) {
  const before = new Set(keysForGroups(routeKeyGroups(path)));
  return keysForGroups([...routeKeyGroups(path), ...groups])
    .filter((key) => !before.has(key))
    .sort();
}

test("a scoped follower takes live scope cursors and retires its acknowledged locks", async () => {
  const name = `on-demand-cursors-${crypto.randomUUID()}`;
  const { host } = startHost(name, "host", hostState());
  const follower = startFollower(name, "/conversation/one");
  await until(() => follower.synced.value);
  const scope = "user:cursor-scope";
  const id = cid("s9");
  const lock = `sessions:${id}:inbox_stashed_at`;
  useInboxStore.setState((state) => ({
    scopeRecords: scopeRecordFixture({ [scope]: { position: 8, v: 1 } }),
    pending: {
      ...state.pending,
      [lock]: {
        type: "field",
        value: null,
        ts: Date.now(),
        ack: [{ s: scope, p: 9 }],
      },
    },
  }));
  host.publish([
    {
      key: "scopeCursors",
      hasValue: true,
      value: { [scope]: { position: 10, v: 1 } },
    },
  ]);
  await until(() => !(lock in useInboxStore.getState().pending));
  expect(follower.wire).toContain("scopeCursors");
});

test("a follower takes the host's Ops badge without holding the Ops keys", async () => {
  const name = `on-demand-ops-badge-${crypto.randomUUID()}`;
  startHost(name, "host", {
    ...hostState(),
    opsRailBadge: { n: 2, words: "2 failing" },
  });
  const follower = startFollower(name, "/conversation/one");
  await until(() => follower.synced.value);
  expect(useInboxStore.getState().opsRailBadge).toEqual({
    n: 2,
    words: "2 failing",
  });
  expect(follower.demand.wanted().has("opsEvents")).toBe(false);
  expect(follower.wire).not.toContain("opsEvents");
  expect(follower.wire).toContain("opsRailBadge");
});

import { expect, jest, test } from "bun:test";
import {
  createReplicationFollower,
  createReplicationHost,
  type ReplicationChannel,
  type ReplicationMessage,
  type ReplicationUpdate,
} from "@platform/engine";
import {
  scopedFollowerChannel,
  scopedHostChannel,
} from "../desktop-panel-transport";
import { replicationTransport } from "../storage-transport";
import {
  demandSnapshotFor,
  replicationFollowerFor,
  replicationHostFor,
} from "../sync-replication";
import { useInboxStore } from "../inboxStore";

test("the scoped snapshot and updates carry only requested keys and preserve their sequence", async () => {
  const name = `test-scope-${crypto.randomUUID()}`;
  const legacy = replicationTransport(name, "host");
  const modern = scopedHostChannel(name, "host", legacy.channel);
  modern.activate();
  const host = replicationHostFor("host", modern.channel, () => ({
    docs: { one: { _id: "one", title: "Initial doc" } },
    tasks: { two: { _id: "two", title: "Excluded task" } },
  }));
  const received: ReplicationUpdate[] = [];
  let usedLegacy = false;
  const scope = scopedFollowerChannel(
    name,
    "panel",
    () => ["docs"],
    () => {
      usedLegacy = true;
      return replicationTransport(name, "panel");
    },
  );
  const ready = Promise.withResolvers<void>();
  const live = Promise.withResolvers<void>();
  let joins = 0;
  const follower = createReplicationFollower({
    selfId: "panel",
    channel: scope.channel,
    replicatedKeys: ["docs", "tasks"],
    isCollectionKey: () => true,
    applyUpdates(batch) {
      received.push(...batch);
      if (batch.some(({ upserts }) => upserts?.[0]?.title === "Live doc"))
        live.resolve();
    },
    onSynced(synced) {
      if (synced) {
        joins++;
        ready.resolve();
      }
    },
  });
  try {
    await ready.promise;
    expect(received.flatMap(({ upserts }) => upserts ?? [])).toEqual([
      { _id: "one", title: "Initial doc" },
    ]);
    host.publish([
      { key: "tasks", upserts: [{ _id: "two", title: "Live task" }] },
    ]);
    host.publish([
      { key: "docs", upserts: [{ _id: "one", title: "Live doc" }] },
    ]);
    await live.promise;
    expect(received.every(({ key }) => key === "docs")).toBe(true);
    expect(joins).toBe(1);
    expect(follower.synced()).toBe(true);
    expect(usedLegacy).toBe(false);
  } finally {
    follower.stop();
    scope.close();
    host.stop();
    modern.close();
    legacy.close();
  }
});

test("a legacy host's snapshot and updates are filtered before entering the panel store", async () => {
  const name = `test-legacy-${crypto.randomUUID()}`;
  const doc = { _id: "legacy-doc", title: "Visible" };
  const task = { _id: "legacy-task", title: "Excluded" };
  const legacy = replicationTransport(name, "old-host");
  const host = createReplicationHost({
    hostId: "old-host",
    channel: legacy.channel,
    getState: () => ({ docs: { [doc._id]: doc }, tasks: { [task._id]: task } }),
    replicatedKeys: ["docs", "tasks"],
    isCollectionKey: () => true,
    applyUpdates() {},
  });
  const original = useInboxStore.getState();
  useInboxStore.setState({ syncRole: "follower" });
  jest.useFakeTimers();
  const scope = scopedFollowerChannel(
    name,
    "panel",
    () => ["docs"],
    () => replicationTransport(name, "panel"),
  );
  const ready = Promise.withResolvers<void>();
  const follower = replicationFollowerFor(
    "panel",
    scope.channel,
    (synced) => {
      if (synced) ready.resolve();
    },
    undefined,
    ["docs"],
  );
  try {
    jest.advanceTimersByTime(2001);
    jest.useRealTimers();
    await ready.promise;
    expect(useInboxStore.getState().docs[doc._id]?.title).toBe(doc.title);
    expect(useInboxStore.getState().tasks[task._id]).toBeUndefined();

    const updated = Promise.withResolvers<void>();
    const stop = useInboxStore.subscribe((state) => {
      if (state.docs[doc._id]?.title === "Updated") updated.resolve();
    });
    try {
      host.publish([
        { key: "tasks", upserts: [{ ...task, title: "Unwanted update" }] },
        { key: "docs", upserts: [{ ...doc, title: "Updated" }] },
      ]);
      await updated.promise;
      expect(useInboxStore.getState().tasks[task._id]).toBeUndefined();
    } finally {
      stop();
    }
  } finally {
    follower.stop();
    scope.close();
    host.stop();
    legacy.close();
    jest.useRealTimers();
    useInboxStore.setState(original, true);
  }
});

test.each(["legacy", "scoped"] as const)(
  "a panel rejoins a %s replacement when a scoped host disappears",
  async (successor) => {
    const name = `test-handoff-${crypto.randomUUID()}`;
    jest.useFakeTimers();
    const first = replicationTransport(name, "first");
    const scopedHost = scopedHostChannel(name, "first", first.channel);
    scopedHost.activate();
    const host = replicationHostFor("first", scopedHost.channel, () => ({
      docs: { row: { _id: "row", title: "First host" } },
    }));
    let usedLegacy = false;
    const scope = scopedFollowerChannel(
      name,
      "panel",
      () => ["docs"],
      () => {
        usedLegacy = true;
        return replicationTransport(name, "panel");
      },
    );
    const ready = Promise.withResolvers<void>();
    const replaced = Promise.withResolvers<void>();
    const live = Promise.withResolvers<void>();
    const roles: boolean[] = [];
    const applied: ReplicationUpdate[] = [];
    const follower = createReplicationFollower({
      selfId: "panel",
      channel: scope.channel,
      replicatedKeys: ["docs", "tasks"],
      isCollectionKey: () => true,
      applyUpdates(batch) {
        applied.push(...batch);
        const title = batch.find(({ key }) => key === "docs")?.upserts?.[0]
          ?.title;
        if (title === "First host") ready.resolve();
        if (title === "Replacement host") replaced.resolve();
        if (title === "Replacement update") live.resolve();
      },
      onSynced(synced) {
        roles.push(synced);
      },
    });
    const replacement = replicationTransport(name, "replacement");
    const replacementScope =
      successor === "scoped"
        ? scopedHostChannel(name, "replacement", replacement.channel)
        : undefined;
    let replacementHost: ReturnType<typeof createReplicationHost> | undefined;
    try {
      await ready.promise;
      host.stop();
      scopedHost.close();
      first.close();
      const replacementState = () => ({
        docs: { row: { _id: "row", title: "Replacement host" } },
        tasks: { other: { _id: "other", title: "Excluded task" } },
      });
      if (replacementScope) {
        replacementScope.activate();
        replacementHost = replicationHostFor(
          "replacement",
          replacementScope.channel,
          replacementState,
        );
      } else {
        replacementHost = createReplicationHost({
          hostId: "replacement",
          channel: replacement.channel,
          getState: replacementState,
          replicatedKeys: ["docs"],
          isCollectionKey: () => true,
          applyUpdates() {},
        });
      }
      if (successor === "legacy") jest.advanceTimersByTime(7001);
      jest.useRealTimers();
      await replaced.promise;
      replacementHost.publish([
        { key: "docs", upserts: [{ _id: "row", title: "Replacement update" }] },
      ]);
      await live.promise;
      expect(roles).toEqual([true, false, true]);
      expect(usedLegacy).toBe(successor === "legacy");
      expect(applied.every(({ key }) => key === "docs")).toBe(true);
    } finally {
      follower.stop();
      scope.close();
      replacementHost?.stop();
      replacementScope?.close();
      replacement.close();
      host.stop();
      scopedHost.close();
      first.close();
      jest.useRealTimers();
    }
  },
);

const settle = async (ms = 20) => {
  await new Promise((resolve) => setTimeout(resolve, ms));
};

function fakeLegacy() {
  const posted: ReplicationMessage[] = [];
  let receive: ((message: ReplicationMessage) => void) | undefined;
  const channel: ReplicationChannel = {
    post: (message) => posted.push(message),
    onMessage(callback) {
      receive = callback;
      return () => {
        receive = undefined;
      };
    },
  };
  return {
    channel,
    posted,
    receive: (message: ReplicationMessage) => receive?.(message),
  };
}

function scopedPeer(name: string, id: string, keys: readonly string[]) {
  const control = new BroadcastChannel(`${name}:scope`);
  const addressed = new BroadcastChannel(`${name}:scope:${id}`);
  const received: Array<Record<string, any>> = [];
  addressed.addEventListener("message", ({ data }) => received.push(data));
  control.postMessage({
    type: "hello",
    from: id,
    keys,
    snapshotRequest: `${id}:1`,
  });
  return {
    control,
    received,
    close() {
      control.close();
      addressed.close();
    },
  };
}

test("a scoped peer gets only its updates, numbered without gaps, and no legacy post without a legacy peer", async () => {
  const name = `test-seq-${crypto.randomUUID()}`;
  const legacy = fakeLegacy();
  const scoped = scopedHostChannel(name, "host", legacy.channel);
  scoped.activate();
  scoped.channel.onMessage(() => {});
  const peer = scopedPeer(name, "peer", ["docs"]);
  try {
    await settle();
    const update = (seq: number, key: string): ReplicationMessage => ({
      type: "update",
      hostId: "host",
      seq,
      origin: "host",
      updates: [{ key, upserts: [{ _id: `${key}-${seq}` }] }],
    });
    scoped.channel.post(update(4, "docs"));
    scoped.channel.post({
      type: "snapshotChunk",
      hostId: "host",
      seq: 5,
      to: "peer",
      request: "peer:1",
      index: 0,
      done: true,
      updates: [],
    });
    scoped.channel.post(update(6, "tasks"));
    scoped.channel.post(update(7, "docs"));
    scoped.channel.post(update(8, "tasks"));
    scoped.channel.post(update(9, "docs"));
    await settle();
    const updates = peer.received.filter(({ type }) => type === "update");
    expect(updates.map(({ seq }) => seq)).toEqual([6, 7]);
    expect(updates.every(({ updates }) => updates.length > 0)).toBe(true);
    expect(
      updates.flatMap(({ updates }) =>
        updates.map(({ upserts }: ReplicationUpdate) => upserts?.[0]?._id),
      ),
    ).toEqual(["docs-7", "docs-9"]);
    expect(legacy.posted).toEqual([]);

    legacy.receive({ type: "hello", from: "old-window" });
    scoped.channel.post(update(10, "tasks"));
    expect(legacy.posted.map(({ type }) => type)).toEqual(["update"]);
  } finally {
    peer.close();
    scoped.close();
  }
});

test("a demanded snapshot streams in chunks across turns", async () => {
  const name = `test-demand-${crypto.randomUUID()}`;
  const scoped = scopedHostChannel(name, "host", fakeLegacy().channel);
  scoped.activate();
  scoped.channel.onMessage(() => {});
  const pulled: number[] = [];
  scoped.serveDemand(function* () {
    for (let i = 0; i < 3; i++) {
      pulled.push(i);
      yield {
        updates: [{ key: "tasks", upserts: [{ _id: `t${i}` }] }],
        done: i === 2,
        completed: i === 2 ? ["tasks"] : [],
      };
    }
  });
  const peer = scopedPeer(name, "peer", ["docs"]);
  try {
    await settle();
    peer.control.postMessage({
      type: "demand",
      from: "peer",
      keys: ["docs", "tasks"],
    });
    await settle(50);
    const chunks = peer.received.filter(
      ({ type }) => type === "demandSnapshot",
    );
    expect(chunks.map(({ index, done }) => [index, done])).toEqual([
      [0, false],
      [1, false],
      [2, true],
    ]);
    expect(chunks.every(({ keys }) => keys.join() === "tasks")).toBe(true);
    expect(pulled).toEqual([0, 1, 2]);
  } finally {
    peer.close();
    scoped.close();
  }
});

test("a follower answers the host pulse on the host-bound channel, at most once per lease third", async () => {
  const name = `test-presence-${crypto.randomUUID()}`;
  const host = new BroadcastChannel(`${name}:scope`);
  const hostBound = new BroadcastChannel(`${name}:scope:presence`);
  const shared: Array<Record<string, any>> = [];
  const bound: Array<Record<string, any>> = [];
  host.addEventListener("message", ({ data }) => shared.push(data));
  hostBound.addEventListener("message", ({ data }) => bound.push(data));
  const follower = scopedFollowerChannel(
    name,
    "panel",
    () => ["docs"],
    () => replicationTransport(name, "panel"),
  );
  try {
    for (let i = 0; i < 4; i++) {
      host.postMessage({ type: "host", hostId: "host" });
      await settle();
    }
    expect(shared.filter(({ type }) => type === "presence")).toEqual([]);
    expect(bound).toEqual([
      { type: "presence", from: "panel", hostId: "host" },
    ]);
  } finally {
    follower.close();
    host.close();
    hostBound.close();
  }
});

function tableOf(prefix: string, count: number) {
  return Object.fromEntries(
    Array.from({ length: count }, (_, i) => [
      `${prefix}${i}`,
      { _id: `${prefix}${i}`, title: `${prefix}${i} initial` },
    ]),
  );
}

function foldRows(received: Array<Record<string, any>>) {
  const rows: Record<string, Record<string, any>> = {};
  for (const message of received) {
    if (message.type !== "update" && message.type !== "demandSnapshot")
      continue;
    for (const update of message.updates as ReplicationUpdate[]) {
      const table = (rows[update.key] ??= {});
      for (const row of update.upserts ?? []) table[row._id] = row;
      for (const id of update.removes ?? []) delete table[id];
    }
  }
  return rows;
}

function openPeerSequence(
  scoped: ReturnType<typeof scopedHostChannel>,
  to: string,
) {
  scoped.channel.post({
    type: "snapshotChunk",
    hostId: "host",
    seq: 1,
    to,
    request: `${to}:1`,
    index: 0,
    done: true,
    updates: [],
  });
}

test("a row changed between demand chunks keeps its newer live state", async () => {
  const name = `test-demand-fresh-${crypto.randomUUID()}`;
  const scoped = scopedHostChannel(name, "host", fakeLegacy().channel);
  scoped.activate();
  scoped.channel.onMessage(() => {});
  const state: Record<string, any> = { tasks: tableOf("t", 300) };
  const host = {} as Parameters<typeof demandSnapshotFor>[0];
  let turns = 0;
  scoped.serveDemand((keys) => {
    const batches = demandSnapshotFor(host, () => state, keys)!;
    return {
      next() {
        const result = batches.next();
        if (turns++ === 0)
          queueMicrotask(() => {
            const changed = { _id: "t280", title: "t280 live" };
            state.tasks = { ...state.tasks, t280: changed };
            delete state.tasks.t290;
            scoped.channel.post({
              type: "update",
              hostId: "host",
              seq: 2,
              origin: "host",
              updates: [
                { key: "tasks", upserts: [changed], removes: ["t290"] },
              ],
            });
          });
        return result;
      },
    };
  });
  const peer = scopedPeer(name, "peer", ["docs"]);
  try {
    await settle();
    openPeerSequence(scoped, "peer");
    peer.control.postMessage({
      type: "demand",
      from: "peer",
      keys: ["docs", "tasks"],
    });
    await settle(50);
    const chunks = peer.received.filter(
      ({ type }) => type === "demandSnapshot",
    );
    expect(chunks.map(({ index, done }) => [index, done])).toEqual([
      [0, false],
      [1, true],
    ]);
    const tasks = foldRows(peer.received).tasks;
    expect(tasks.t280).toEqual({ _id: "t280", title: "t280 live" });
    expect(tasks.t290).toBeUndefined();
    expect(Object.keys(tasks)).toHaveLength(299);
  } finally {
    peer.close();
    scoped.close();
  }
});

test("a second demand mid-stream still delivers every key it keeps", async () => {
  const name = `test-demand-again-${crypto.randomUUID()}`;
  const scoped = scopedHostChannel(name, "host", fakeLegacy().channel);
  scoped.activate();
  scoped.channel.onMessage(() => {});
  const state: Record<string, any> = {
    tasks: tableOf("t", 256 * 40),
    plans: tableOf("p", 3),
  };
  const host = {} as Parameters<typeof demandSnapshotFor>[0];
  scoped.serveDemand((keys) => demandSnapshotFor(host, () => state, keys));
  const peer = scopedPeer(name, "peer", ["docs", "sessions"]);
  let redemanded = false;
  const control = peer.control;
  const addressed = new BroadcastChannel(`${name}:scope:peer`);
  addressed.addEventListener("message", ({ data }) => {
    if (redemanded || data.type !== "demandSnapshot") return;
    redemanded = true;
    control.postMessage({
      type: "demand",
      from: "peer",
      keys: ["docs", "tasks", "plans"],
    });
  });
  try {
    await settle();
    openPeerSequence(scoped, "peer");
    control.postMessage({
      type: "demand",
      from: "peer",
      keys: ["docs", "sessions", "tasks"],
    });
    await settle(400);
    const chunks = peer.received.filter(
      ({ type }) => type === "demandSnapshot",
    );
    const restarted = chunks.find(({ keys }) => keys.includes("plans"));
    expect(restarted?.keys).toEqual(["tasks", "plans"]);
    expect(chunks.at(-1)?.done).toBe(true);
    const rows = foldRows(peer.received);
    expect(Object.keys(rows.tasks)).toHaveLength(256 * 40);
    expect(Object.keys(rows.plans)).toHaveLength(3);
  } finally {
    addressed.close();
    peer.close();
    scoped.close();
  }
});

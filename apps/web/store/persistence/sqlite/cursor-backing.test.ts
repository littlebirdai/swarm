import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { createSqliteWorkerClient } from "./worker-client";
import {
  clientOptions,
  createWorkerTap,
  tapSpawner,
  removeTempDirs,
  tempDir,
  delay,
} from "./__tests__/client-harness";
import {
  createDiskWorkerSpawner,
  patch,
  waitUntil,
} from "./__tests__/worker-testkit";
import { epochDirectory, epochId, type CacheEpoch } from "./protocol";

afterEach(removeTempDirs);

async function storedEventually(read: () => Promise<boolean>) {
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    if (await read()) return true;
    await delay(10);
  }
  return false;
}

function cursorState() {
  return {
    host: true,
    state: {
      sessions: { s: { _id: "s", updated_at: Date.now() } },
      tasks: {
        ["t".repeat(32)]: { _id: "t".repeat(32), updated_at: Date.now() },
      },
      docs: { d: { _id: "d" } },
      plans: { p: { _id: "p" } },
      projects: { project: { _id: "project" } },
      syncMeta: { cursor: 7 },
    },
    evicted: new Set<string>(),
  };
}

test("full cursor backing writes the complete set only from a host without evictions", async () => {
  const view = cursorState();
  const dir = tempDir("full-cursor-");
  const options = clientOptions(dir, { cursorState: () => view });
  const disk = createDiskWorkerSpawner(dir, options.channelTransport);
  const client = createSqliteWorkerClient({
    ...options,
    spawnWorker: disk.spawner,
  });
  const keys = Object.keys(view.state);
  try {
    client.setHydrating(true);
    await client.loadCache(["sessions"]);
    await client.flushPersistence();
    expect(await client.loadCache(["sessions"])).toBeNull();
    view.host = false;
    client.setHydrating(false);
    await client.flushPersistence();
    expect(await client.loadCache(["sessions"])).toBeNull();
    view.host = true;
    view.evicted.add("docs");
    await client.flushPersistence();
    expect(await client.loadCache(["sessions"])).toBeNull();
    view.evicted.clear();
    client.backCursor();
    expect(
      await storedEventually(async () =>
        Boolean(await client.loadCache(["sessions"])),
      ),
    ).toBe(true);
    const db = disk.openDbs[0]!;
    const rows = db
      .query<{ collection: string; value: string }, []>(
        "SELECT collection, value FROM collection_rows ORDER BY collection",
      )
      .all();
    const state = Object.fromEntries(
      rows.map(({ collection, value }) => {
        const row = JSON.parse(value) as { _id: string };
        return [collection, { [row._id]: row }];
      }),
    );
    expect(state).toEqual(
      Object.fromEntries(
        keys
          .filter((key) => key !== "syncMeta")
          .map((key) => [key, view.state[key as keyof typeof view.state]]),
      ),
    );
    expect(await client.loadCache(["syncMeta"])).toEqual({
      syncMeta: view.state.syncMeta,
    });
  } finally {
    await client.close();
  }
});

test("adopting a replicated cursor unbacks the file and requests a full write", async () => {
  const view = cursorState();
  const client = createSqliteWorkerClient(
    clientOptions(tempDir("replica-cursor-"), { cursorState: () => view }),
  );
  try {
    await client.loadCache(["sessions"]);
    await client.flushPersistence();
    expect(await client.loadCache(["syncMeta"])).toEqual({
      syncMeta: { cursor: 7 },
    });
    view.state.syncMeta = { cursor: 9 };
    view.evicted.add("docs");
    client.adoptCursor("replica");
    client.writePatches([patch("syncMeta")], view.state);
    await client.flushPersistence();
    expect(await client.loadCache(["syncMeta"])).toEqual({
      syncMeta: { cursor: 7 },
    });
    view.evicted.clear();
    client.adoptCursor("replica");
    expect(
      await storedEventually(
        async () =>
          (await client.loadCache(["syncMeta"]))?.syncMeta?.cursor === 9,
      ),
    ).toBe(true);
  } finally {
    await client.close();
  }
});

test("switching to a fresh lineage announces a refill", async () => {
  const events: CacheEpoch[] = [];
  const options = clientOptions(tempDir("cursor-refill-"), {
    onGenerationRotated: (epoch) => events.push(epoch),
  });
  const client = createSqliteWorkerClient(options);
  try {
    await client.loadCache(["sessions"]);
    const previous = client.currentEpoch()!;
    const copied = { ...previous, generation: previous.generation + 1 };
    options.epochStore.write(copied);
    await waitUntil(
      () => client.currentEpoch()?.generation === copied.generation,
    );
    await client.loadCache(["sessions"]);
    expect(events).toEqual([]);
    const fresh = {
      ...copied,
      generation: copied.generation + 1,
      copyLineage: copied.generation + 1,
    };
    options.epochStore.write(fresh);
    await waitUntil(
      () => client.currentEpoch()?.generation === fresh.generation,
    );
    await client.loadCache(["sessions"]);
    expect(events).toEqual([fresh]);
  } finally {
    await client.close();
  }
});

test("a role change invalidates file backing before the next cursor flush", async () => {
  const view = cursorState();
  const client = createSqliteWorkerClient(
    clientOptions(tempDir("role-cursor-"), { cursorState: () => view }),
  );
  try {
    await client.loadCache(["sessions"]);
    await client.flushPersistence();
    expect((await client.loadCache(["syncMeta"]))?.syncMeta).toEqual({
      cursor: 7,
    });

    view.host = false;
    view.state.syncMeta = { cursor: 9 };
    client.invalidateCursor();
    client.writePatches([patch("syncMeta")], view.state);
    await client.flushPersistence();
    expect((await client.loadCache(["syncMeta"]))?.syncMeta).toEqual({
      cursor: 7,
    });

    view.host = true;
    client.invalidateCursor();
    await client.flushPersistence();
    expect((await client.loadCache(["syncMeta"]))?.syncMeta).toEqual({
      cursor: 9,
    });
  } finally {
    await client.close();
  }
});

test("a solo host cannot replace an unreadable generation with an empty file", async () => {
  const dir = tempDir("unelected-cursor-");
  const tap = createWorkerTap();
  const phases: string[] = [];
  const options = clientOptions(dir, {
    onConnectionState: (state) => phases.push(state.kind),
    cursorState,
    canPrepareEmpty: () => false,
  });
  const client = createSqliteWorkerClient({
    ...options,
    spawnWorker: tapSpawner(options.spawnWorker, tap),
  });
  try {
    await client.loadCache(["sessions"]);
    client.setHydrating(false);
    const source = client.currentEpoch()!;
    unlinkSync(join(dir, epochDirectory(source).slice(1), "cache.sqlite3"));
    tap.deliver.get(source.generation)!({
      type: "worker-closing",
      epochId: epochId(source),
      workerId: "w-1",
    });
    await waitUntil(
      () => phases.includes("rotating") && phases.at(-1) !== "rotating",
    );
    expect(phases.at(-1)).toBe("ownerRead");
    expect(options.epochStore.read()).toEqual(source);
    expect(tap.spawned.map((epoch) => epoch.generation)).toEqual([1, 2]);
  } finally {
    await client.close();
  }
});

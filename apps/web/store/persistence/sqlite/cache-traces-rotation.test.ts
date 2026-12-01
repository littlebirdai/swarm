import { afterAll, afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { epochDirectory } from "./protocol";
import {
  metaPatches,
  openOrigin,
  openWindow,
  startClient,
  signedInState,
  step,
  waitFor,
  type TraceOrigin,
} from "./__tests__/trace-harness";

const RECORDED = join(
  import.meta.dir,
  "__tests__",
  "cache-traces-rotation.json",
);
const recording = process.env.TRACE_RECORD === "1";
const recorded: Record<string, unknown> = recording
  ? {}
  : JSON.parse(readFileSync(RECORDED, "utf8"));
const observed: Record<string, unknown> = {};

let origin: TraceOrigin | null = null;

afterEach(async () => {
  await origin?.restore();
  origin = null;
});

afterAll(() => {
  if (recording)
    writeFileSync(RECORDED, `${JSON.stringify(observed, null, 2)}\n`);
});

function record(name: string, extra: Record<string, unknown> = {}) {
  const trace = {
    triples: origin!.triples,
    timeline: origin!.timeline,
    ...extra,
  };
  observed[name] = trace;
  if (!recording) expect(trace).toEqual(recorded[name] as typeof trace);
}

async function boot(client: {
  setHydrating(value: boolean): void;
  loadCache(keys?: readonly string[]): Promise<Record<string, any> | null>;
}) {
  client.setHydrating(true);
  const loaded = await client.loadCache(["currentUser", "threadUnread"]);
  client.setHydrating(false);
  return loaded;
}

test("a failed batch is requeued and the copied generation carries the rows", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  await step(origin, w1, "boot", () => boot(c1));
  await step(origin, w1, "flush", async () => {
    c1.writePatches(metaPatches(), signedInState("userA", 1));
    await c1.flushPersistence();
  });
  const committed = "c".repeat(32);
  const g1Epoch = c1.currentEpoch()!;
  const g1File = join(
    origin.root,
    epochDirectory(g1Epoch).slice(1),
    "cache.sqlite3",
  );
  for (const open of origin.worker.databases) {
    open.exec(`
      CREATE TEMP TRIGGER fail_batch BEFORE INSERT ON meta
      WHEN NEW.key = 'threadUnread' AND NEW.value = '{"count":2}'
      BEGIN SELECT RAISE(ABORT, 'deliberate write failure'); END
    `);
  }
  await step(origin, w1, "flush(fails)+rotate", async () => {
    c1.writePatches(
      [...metaPatches(), { op: "replace", path: ["sessions"], value: null }],
      {
        ...signedInState("userA", 2),
        sessions: {
          [committed]: {
            _id: committed,
            session_id: "queued",
            updated_at: Date.now(),
          },
        },
      },
    );
    await c1.flushPersistence();
  });
  expect(await waitFor(() => c1.currentEpoch()?.generation === 2)).toBe(true);
  await step(origin, w1, "flush(requeued)", () => c1.flushPersistence());
  const g2Epoch = c1.currentEpoch()!;
  const copied = join(origin.root, "copied-cache.sqlite3");
  writeFileSync(copied, readFileSync(g1File));
  const copyDb = new Database(copied, { readonly: true });
  const copiedCheck = copyDb
    .query<{ quick_check: string }, []>("PRAGMA quick_check")
    .get();
  const copiedMeta = Object.fromEntries(
    copyDb
      .query<{ key: string; value: string }, []>("SELECT key, value FROM meta")
      .all()
      .map((row) => [row.key, JSON.parse(row.value)]),
  );
  copyDb.close();
  const g2File = join(
    origin.root,
    epochDirectory(g2Epoch).slice(1),
    "cache.sqlite3",
  );
  const g2 = new Database(g2File, { readonly: true });
  const g2Meta = Object.fromEntries(
    g2
      .query<{ key: string; value: string }, []>("SELECT key, value FROM meta")
      .all()
      .map((row) => [row.key, JSON.parse(row.value)]),
  );
  const g2Sessions = g2
    .query<{ id: string }, []>(
      "SELECT id FROM collection_rows WHERE collection = 'sessions'",
    )
    .all()
    .map((row) => row.id);
  g2.close();
  expect(copiedMeta.threadUnread).toEqual({ count: 1 });
  expect(g2Meta.threadUnread).toEqual({ count: 2 });
  expect(g2Sessions).toEqual([committed]);
  record("failed-batch-requeued", {
    copiedQuickCheck: copiedCheck?.quick_check ?? null,
    copiedThreadUnread: copiedMeta.threadUnread ?? null,
    g2ThreadUnread: g2Meta.threadUnread ?? null,
    g2SessionRows: g2Sessions,
  });
});

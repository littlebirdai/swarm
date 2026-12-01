import "fake-indexeddb/auto";
import { stampCacheOwner } from "./fixtures/signedInPrincipal";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { expect, test } from "bun:test";
import Dexie from "dexie";
import { _reopenForTests } from "../persistence/db";
import {
  _resetPersistedShadow,
  writePatchesToIDB,
} from "../persistence/collection-writer";
import { flushLivenessWrites } from "../persistence/idb-liveness-lane";
import { setHydrating } from "../persistence/hydration";

await _reopenForTests({ indexedDB, IDBKeyRange });
Dexie.dependencies.indexedDB = indexedDB;
Dexie.dependencies.IDBKeyRange = IDBKeyRange;
await stampCacheOwner();
setHydrating(false);

const db = () =>
  Dexie.connections.find((d) => d.name === "codecast-store") as any;
const ID = (n: number) => `k17row${String(n).padStart(26, "a")}`;
const settle = () => Bun.sleep(30);

test("holds liveness-only session changes and syncMeta for the liveness flush, rows first", async () => {
  _resetPersistedShadow();
  const S = (n: number) => `jx7sess${String(n).padStart(25, "a")}`;
  const base = {
    _id: S(1),
    title: "t",
    agent_status: "working",
    message_count: 1,
    updated_at: 1,
    open_tasks: [{ short_id: "ct-1" }],
  };
  let sessions: Record<string, any> = {
    [S(1)]: base,
    [S(2)]: { ...base, _id: S(2) },
  };
  writePatchesToIDB(
    [{ op: "replace", path: ["sessions"], value: sessions } as any],
    { sessions, pending: {} },
  );
  await settle();
  expect((await db().sessions.get(S(1))).message_count).toBe(1);

  const writes: string[] = [];
  const sessionsPut = db().sessions.bulkPut.bind(db().sessions);
  db().sessions.bulkPut = (rows: any[]) => {
    writes.push(...rows.map((r) => `row:${r._id}:${r.message_count}`));
    return sessionsPut(rows);
  };
  const metaPut = db().meta.put.bind(db().meta);
  db().meta.put = (row: any) => {
    if (row.key === "syncMeta") writes.push(`syncMeta:${row.value.s.cursor}`);
    return metaPut(row);
  };

  for (let i = 2; i <= 20; i++) {
    sessions = {
      ...sessions,
      [S(1)]: {
        ...sessions[S(1)],
        message_count: i,
        updated_at: i,
        open_tasks: [{ short_id: "ct-1" }],
      },
    };
    const syncMeta = {
      s: { cursor: i },
      "synclog:v1:user:viewer": { cursor: i },
    };
    writePatchesToIDB(
      [
        {
          op: "replace",
          path: ["sessions", S(1), "message_count"],
          value: i,
        } as any,
        { op: "replace", path: ["syncMeta", "s"], value: syncMeta.s } as any,
      ],
      { sessions, syncMeta, pending: {} },
    );
  }
  await Bun.sleep(300);
  expect(writes).toEqual([]);
  expect((await db().sessions.get(S(1))).message_count).toBe(1);

  sessions = {
    ...sessions,
    [S(2)]: { ...sessions[S(2)], agent_status: "idle", message_count: 9 },
  };
  writePatchesToIDB(
    [
      {
        op: "replace",
        path: ["sessions", S(2), "agent_status"],
        value: "idle",
      } as any,
    ],
    { sessions, syncMeta: { s: { cursor: 20 } }, pending: {} },
  );
  await settle();
  expect(writes).toEqual([`row:${S(2)}:9`]);

  flushLivenessWrites();
  await settle();
  expect(writes).toEqual([`row:${S(2)}:9`, `row:${S(1)}:20`, "syncMeta:20"]);
  expect((await db().sessions.get(S(1))).message_count).toBe(20);
  expect((await db().meta.get("syncMeta")).value).toEqual({
    s: { cursor: 20 },
  });

  db().sessions.bulkPut = sessionsPut;
  db().meta.put = metaPut;
});

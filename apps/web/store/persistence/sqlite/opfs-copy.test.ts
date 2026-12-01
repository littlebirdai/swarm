import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { driverFor, epoch } from "./__tests__/ownership-harness";
import {
  copyPool,
  prepareCopiedDatabase,
  type PoolDirectory,
} from "./opfs-copy";
import { epochDirectory } from "./protocol";
import { openSchema } from "./schema";

function file(contents: number[]) {
  const bytes = [...contents];
  return {
    bytes,
    kind: "file" as const,
    async createSyncAccessHandle() {
      return {
        getSize: () => bytes.length,
        read(buffer: Uint8Array, { at }: { at: number }) {
          buffer.set(bytes.slice(at, at + buffer.length));
          return Math.min(bytes.length - at, buffer.length);
        },
        write(buffer: Uint8Array, { at }: { at: number }) {
          for (const [index, value] of buffer.entries())
            bytes[at + index] = value;
          return buffer.length;
        },
        flush() {},
        close() {},
      };
    },
  };
}

function directory() {
  const entries = new Map<string, PoolDirectory | ReturnType<typeof file>>();
  return {
    kind: "directory" as const,
    entries: async function* () {
      yield* entries;
    },
    async getDirectoryHandle(
      name: string,
      options?: { create: boolean },
    ): Promise<PoolDirectory> {
      const existing = entries.get(name);
      if (existing?.kind === "directory") return existing;
      if (!options?.create) throw new Error("Directory missing");
      const next = directory();
      entries.set(name, next);
      return next;
    },
    async getFileHandle(name: string, options?: { create: boolean }) {
      const existing = entries.get(name);
      if (existing?.kind === "file") return existing;
      if (!options?.create) throw new Error("File missing");
      const next = file([]);
      entries.set(name, next);
      return next;
    },
    entriesByName: entries,
  };
}

test("raw OPFS copy preserves every pool file, including rollback-journal bytes", async () => {
  const root = directory();
  const source = directory();
  const opaque = directory();
  const database = Array.from({ length: 66000 }, (_, i) => i % 256);
  const journal = [6, 2, 9];
  opaque.entriesByName.set("a", file(database));
  opaque.entriesByName.set("b", file(journal));
  source.entriesByName.set(".opaque", opaque);
  root.entriesByName.set(epochDirectory(epoch()).slice(1), source);

  await copyPool(root, epoch(), epoch(2));
  const copy = await root.getDirectoryHandle(epochDirectory(epoch(2)).slice(1));
  const pool = await copy.getDirectoryHandle(".opaque");
  expect(await pool.getFileHandle("a")).toMatchObject({ bytes: database });
  expect(await pool.getFileHandle("b")).toMatchObject({ bytes: journal });
});

test("copy refuses an empty source and a database with user_version zero", async () => {
  const root = directory();
  const source = directory();
  root.entriesByName.set(epochDirectory(epoch()).slice(1), source);
  await source.getDirectoryHandle(".opaque", { create: true });
  await expect(copyPool(root, epoch(), epoch(2))).rejects.toThrow("empty");
  const db = new Database(":memory:");
  try {
    expect(() =>
      prepareCopiedDatabase(driverFor(db), epoch(), epoch(2)),
    ).toThrow("Unsupported SQLite cache version");
  } finally {
    db.close();
  }
});

test("reset preparation prunes settled rows and cursor state and merges the captured rows", () => {
  const db = new Database(":memory:");
  try {
    const driver = driverFor(db);
    openSchema(driver, false, 116);
    const settled = "a".repeat(32);
    const journalNamed = "b".repeat(32);
    db.exec(`
      INSERT INTO collection_rows VALUES
        ('tasks', '${settled}', NULL, '{}'),
        ('tasks', '${journalNamed}', NULL, '{}'),
        ('tasks', 'stub', NULL, '{}'),
        ('removedRows', 'synthetic', NULL, '{}');
      INSERT INTO meta VALUES ('syncMeta', '{}'), ('scopeTombstones', '{}'),
        ('bookmarks', '{}'), ('synclog:v1:one', '{"generationId":"v116-a1-g1"}');
    `);
    prepareCopiedDatabase(driver, epoch(), epoch(1, 2), {
      convexCollections: ["tasks"],
      protectedRows: [{ collection: "tasks", id: journalNamed }],
      capture: [
        { collection: "tasks", id: "captured", timestamp: null, value: "{}" },
      ],
    });
    expect(
      db.query("SELECT id FROM collection_rows ORDER BY id").all(),
    ).toEqual([{ id: journalNamed }, { id: "captured" }, { id: "stub" }]);
    expect(db.query("SELECT key FROM meta ORDER BY key").all()).toEqual([
      { key: "bookmarks" },
      { key: "scopeTombstones" },
    ]);
  } finally {
    db.close();
  }
});

test("reset prunes parents with only settled comments and retains parents with an unsent comment", () => {
  const db = new Database(":memory:");
  try {
    const driver = driverFor(db);
    openSchema(driver, false, 116);
    const insert = db.query(
      "INSERT INTO collection_rows VALUES (?, ?, NULL, ?)",
    );
    const settled = "a".repeat(32);
    const unsent = "b".repeat(32);
    for (const collection of [
      "taskComments",
      "projectUpdates",
      "pageThreads",
    ]) {
      insert.run(
        collection,
        settled,
        JSON.stringify({ comments: [{ _id: settled }] }),
      );
      insert.run(
        collection,
        unsent,
        JSON.stringify({
          comments: [{ _id: settled }, { _id: "local-comment" }],
        }),
      );
    }
    prepareCopiedDatabase(driver, epoch(), epoch(1, 2), {
      convexCollections: ["taskComments", "projectUpdates"],
      protectedRows: [],
      capture: [],
    });
    expect(
      db
        .query("SELECT collection, id FROM collection_rows ORDER BY collection")
        .all(),
    ).toEqual([
      { collection: "pageThreads", id: unsent },
      { collection: "projectUpdates", id: unsent },
      { collection: "taskComments", id: unsent },
    ]);
  } finally {
    db.close();
  }
});

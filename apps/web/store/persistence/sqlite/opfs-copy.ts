import {
  epochDirectory,
  epochId,
  type CacheEpoch,
  type ResetPreparation,
} from "./protocol";
import { openSchema, type SqliteDriver } from "./schema";

export const SAH_CONTENTION_RETRY_MS = [40, 120];

type AccessHandle = {
  getSize(): number;
  read(buffer: Uint8Array, options: { at: number }): number;
  write(buffer: Uint8Array, options: { at: number }): number;
  flush(): void;
  close(): void;
};

type File = { kind: "file"; createSyncAccessHandle(): Promise<AccessHandle> };
export type PoolDirectory = {
  kind: "directory";
  entries(): AsyncIterable<[string, PoolDirectory | File]>;
  getDirectoryHandle(
    name: string,
    options?: { create: boolean },
  ): Promise<PoolDirectory>;
  getFileHandle(name: string, options?: { create: boolean }): Promise<File>;
};

export class UnreadableCopy extends Error {}

export async function copyPool(
  root: PoolDirectory,
  source: CacheEpoch,
  target: CacheEpoch,
) {
  const sourceDirectory = async () => {
    const from = await root.getDirectoryHandle(epochDirectory(source).slice(1));
    return { from, opaque: await from.getDirectoryHandle(".opaque") };
  };
  const { from, opaque } = await sourceDirectory().catch((error: unknown) => {
    if (
      error instanceof DOMException &&
      (error.name === "NotFoundError" || error.name === "TypeMismatchError")
    )
      throw new UnreadableCopy("Source SQLite pool is missing", {
        cause: error,
      });
    throw error;
  });
  let hasFile = false;
  for await (const [, entry] of opaque.entries()) {
    if (entry.kind === "file") hasFile = true;
  }
  if (!hasFile) throw new UnreadableCopy("Source SQLite pool is empty");

  const to = await root.getDirectoryHandle(epochDirectory(target).slice(1), {
    create: true,
  });
  const buffer = new Uint8Array(64 * 1024);
  const copyDirectory = async (
    parent: PoolDirectory,
    destination: PoolDirectory,
  ): Promise<void> => {
    for await (const [name, entry] of parent.entries()) {
      if (entry.kind === "directory") {
        await copyDirectory(
          entry,
          await destination.getDirectoryHandle(name, { create: true }),
        );
        continue;
      }
      const reader = await entry.createSyncAccessHandle();
      try {
        const file = await destination.getFileHandle(name, { create: true });
        const writer = await file.createSyncAccessHandle();
        try {
          const size = reader.getSize();
          for (let at = 0; at < size;) {
            const chunk = buffer.subarray(
              0,
              Math.min(buffer.length, size - at),
            );
            const read = reader.read(chunk, { at });
            if (
              read <= 0 ||
              writer.write(chunk.subarray(0, read), { at }) !== read
            )
              throw new Error("Incomplete SQLite pool copy");
            at += read;
          }
          writer.flush();
        } finally {
          writer.close();
        }
      } finally {
        reader.close();
      }
    }
  };
  await copyDirectory(from, to);
}

export function prepareCopiedDatabase(
  db: SqliteDriver,
  source: CacheEpoch | undefined,
  target: CacheEpoch,
  reset?: ResetPreparation,
) {
  openSchema(db, Boolean(source), target.schemaVersion);
  db.transaction(() => {
    if (reset) pruneReset(db, reset);
    else if (source)
      db.exec(`
      DELETE FROM meta WHERE key GLOB 'synclog:v1:*'
      AND CASE WHEN json_valid(value)
        THEN json_extract(value, '$.generationId') IS NOT '${epochId(source)}'
        ELSE 1 END;
      UPDATE meta SET value = json_set(value, '$.generationId', '${epochId(target)}')
      WHERE key GLOB 'synclog:v1:*';
    `);
  })();
  const check = db.prepare<{ quick_check: string }>("PRAGMA quick_check");
  try {
    const result = check.all();
    if (result.length !== 1 || result[0]?.quick_check !== "ok")
      throw new UnreadableCopy("SQLite copy failed quick_check");
  } finally {
    check.finalize?.();
  }
}

function pruneReset(db: SqliteDriver, reset: ResetPreparation) {
  const convex = JSON.stringify(reset.convexCollections);
  const protectedRows = JSON.stringify(reset.protectedRows);
  const prune = db.prepare(`
    DELETE FROM collection_rows AS row
    WHERE NOT (
      (row.collection IN (SELECT value FROM json_each(?))
        AND (length(row.id) <> 32 OR row.id GLOB '*[^a-z0-9]*'))
      OR EXISTS (SELECT 1 FROM json_each(?) AS protected
        WHERE protected.value ->> 'collection' = row.collection AND protected.value ->> 'id' = row.id)
      OR (row.collection IN ('taskComments', 'projectUpdates', 'pageThreads')
        AND EXISTS (SELECT 1 FROM json_each(row.value, '$.comments') AS comment
          WHERE length(comment.value ->> '_id') <> 32 OR (comment.value ->> '_id') GLOB '*[^a-z0-9]*'))
    )
  `);
  const insert = db.prepare(
    "INSERT OR REPLACE INTO collection_rows VALUES (?, ?, ?, ?)",
  );
  try {
    prune.run(convex, protectedRows);
    db.exec(`
      DELETE FROM meta WHERE key = 'syncMeta' OR key GLOB 'synclog:v1:*';
      DELETE FROM message_rows;
      DELETE FROM conversation_meta;
    `);
    for (const row of reset.capture)
      insert.run(row.collection, row.id, row.timestamp, row.value);
  } finally {
    prune.finalize?.();
    insert.finalize?.();
  }
}

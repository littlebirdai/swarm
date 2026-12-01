import fs from "node:fs";
import type { IngestIdentity } from "./ingestTypes.js";

export function ingestIdentity(s: fs.Stats): IngestIdentity {
  return {
    dev: s.dev,
    ino: s.ino,
    birthtimeMs: s.birthtimeMs,
    ctimeMs: s.ctimeMs,
    mtimeMs: s.mtimeMs,
    size: s.size,
  };
}

export function sameIngestFile(a: IngestIdentity, b: IngestIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs;
}

export function samePersistedFile(
  a: { ino: number; birthtimeMs: number },
  b: { ino: number; birthtimeMs: number },
): boolean {
  return a.ino === b.ino && a.birthtimeMs === b.birthtimeMs;
}

export function sameIngestSnapshot(
  a: IngestIdentity,
  b: IngestIdentity,
): boolean {
  return (
    sameIngestFile(a, b) &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}

export async function ingestWalIdentity(
  file: string,
): Promise<IngestIdentity | null> {
  try {
    return ingestIdentity(await fs.promises.stat(file + "-wal"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
}

export function sameIngestWal(
  a: IngestIdentity | null,
  b: IngestIdentity | null,
): boolean {
  if (a === null || b === null) return a === b;
  return sameIngestFile(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

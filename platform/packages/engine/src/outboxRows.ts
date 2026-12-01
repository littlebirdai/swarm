import type { OutboxEntry } from "./types";

export function outboxRowKeys(entry: Pick<OutboxEntry, "patches" | "locks">): Set<string> {
  const out = new Set<string>();
  for (const lock of entry.locks ?? []) {
    if (lock.storeKey && lock.recordId) out.add(`${lock.storeKey}:${lock.recordId}`);
  }
  for (const [table, rows] of Object.entries((entry.patches ?? {}) as Record<string, any>)) {
    if (!rows || typeof rows !== "object") continue;
    for (const rowId of Object.keys(rows)) out.add(`${table}:${rowId}`);
  }
  return out;
}

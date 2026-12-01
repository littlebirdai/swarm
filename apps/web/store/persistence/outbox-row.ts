import type { ActionFieldLock, OutboxEntry } from "@platform/engine";

type PackedLock = [
  key: string,
  storeKey: string,
  recordId: string,
  field: string,
  ts: number,
  value: unknown,
  prior: unknown,
  hadPrior: boolean,
  lock?: string,
  rowKey?: string,
  details?: Pick<ActionFieldLock, "priorLock" | "membership" | "index">,
];

export type OutboxRow = Omit<OutboxEntry, "locks"> & {
  locks?: PackedLock[];
};

export function encodeOutboxRow(entry: OutboxEntry): OutboxRow {
  const { locks, ...row } = entry;
  if (!locks) return row;
  return {
    ...row,
    locks: locks.map(
      ({
        key,
        storeKey,
        recordId,
        field,
        ts,
        value,
        prior,
        hadPrior,
        lock,
        rowKey,
        ...details
      }): PackedLock => {
        const packed: PackedLock = [
          key,
          storeKey,
          recordId,
          field,
          ts,
          value,
          prior,
          hadPrior,
          lock,
          rowKey,
        ];
        if (Object.keys(details).length) packed.push(details);
        return packed;
      },
    ),
  };
}

export function decodeOutboxRow(
  row: Omit<OutboxRow, "locks"> & { locks?: (PackedLock | ActionFieldLock)[] },
): OutboxEntry {
  const { locks, ...entry } = row;
  if (!locks) return entry;
  return {
    ...entry,
    locks: locks.map((stored) => {
      if (!Array.isArray(stored)) return stored;
      const [
        key,
        storeKey,
        recordId,
        field,
        ts,
        value,
        prior,
        hadPrior,
        lock,
        rowKey,
        details,
      ] = stored;
      return {
        ...details,
        key,
        storeKey,
        recordId,
        field,
        ts,
        value,
        prior,
        hadPrior,
        lock,
        rowKey,
      };
    }),
  };
}

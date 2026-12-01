import {
  applyPendingMessageWrite,
  pendingMessageWrites,
  pendingMessagesFromRecords,
  retireStalePendingRecords,
  type PendingMessageRecord,
  type PendingMessages,
} from "../../pendingMessageJournal";

const prefix = "cast-pending-input:v2:";
const keyFor = (owner: string, id: string) =>
  `${prefix}${encodeURIComponent(owner)}:${encodeURIComponent(id)}`;

function keys(storage: Storage): string[] {
  return Array.from({ length: storage.length }, (_, i) =>
    storage.key(i),
  ).filter((key): key is string => key !== null && key.startsWith(prefix));
}

export function writeWebPendingInput(
  before: PendingMessages,
  after: PendingMessages,
  owner: string | undefined,
  storage: () => Storage = () => localStorage,
): string[] {
  const writes = pendingMessageWrites(before, after);
  if (!owner) {
    if (writes.some((write) => !write.removed))
      throw new Error(
        "Sign in before sending a message so it can be saved safely.",
      );
    return [];
  }
  const failed: string[] = [];
  const known = new Set(
    Object.values(before).flatMap((rows) =>
      rows.map((row) => row._clientId || row._id),
    ),
  );
  for (const write of writes) {
    try {
      const target = storage();
      const key = keyFor(owner, write.id);
      if (write.removed) target.removeItem(key);
      else {
        const raw = target.getItem(key);
        if (raw === null && known.has(write.id)) continue;
        if (write.fields) delete write.fields.saveFailed;
        target.setItem(
          key,
          JSON.stringify(
            applyPendingMessageWrite(raw ? JSON.parse(raw) : undefined, write),
          ),
        );
      }
    } catch {
      if (!write.removed) failed.push(write.id);
    }
  }
  return failed;
}

export function readWebPendingInput(
  owner: string,
  storage: () => Storage = () => localStorage,
): PendingMessages {
  try {
    const target = storage();
    const ownerPrefix = `${prefix}${encodeURIComponent(owner)}:`;
    const rows = new Map<string, PendingMessageRecord>();
    for (const key of keys(target)) {
      if (!key.startsWith(ownerPrefix)) continue;
      const raw = target.getItem(key);
      if (!raw) continue;
      try {
        const record = JSON.parse(raw) as PendingMessageRecord;
        if (record?.removed === true) target.removeItem(key);
        else if (record?.id && record.conversationId && record.message)
          rows.set(key, record);
      } catch {}
    }
    const { kept, retired } = retireStalePendingRecords(
      [...rows.values()],
      Date.now(),
    );
    for (const row of retired) {
      try {
        target.removeItem(keyFor(owner, row.id));
      } catch {}
    }
    return pendingMessagesFromRecords(kept);
  } catch {
    return {};
  }
}

export function sweepWebPendingInput(
  token: () => { principal: string | null; state: string },
  storage: () => Storage = () => localStorage,
): boolean {
  const readable = (state: string) => state === "named" || state === "absent";
  try {
    if (!readable(token().state)) return false;
    const target = storage();
    let complete = true;
    for (const key of keys(target)) {
      const { principal, state } = token();
      if (!readable(state)) return false;
      if (
        principal &&
        key.startsWith(`${prefix}${encodeURIComponent(principal)}:`)
      )
        continue;
      try {
        target.removeItem(key);
      } catch {
        complete = false;
      }
    }
    return complete;
  } catch {
    return false;
  }
}

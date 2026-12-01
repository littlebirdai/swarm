import type { OutboxEntry } from "@platform/engine";

type NativeOutboxStorage = {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<unknown>;
};

export function createNativeOutbox(
  Storage: NativeOutboxStorage | null,
  OUTBOX_KEY: string,
  principalConfigured: () => boolean,
  outboxAccountId: () => string | null,
  diskOwnerSync: () => string | null,
) {
  async function readOutbox(): Promise<OutboxEntry[]> {
    if (!Storage) return [];
    const raw = await Storage.getItem(OUTBOX_KEY);
    if (raw == null) return [];
    return JSON.parse(raw) as OutboxEntry[];
  }

  let _outboxQueue: Promise<unknown> = Promise.resolve();

  function mutateOutbox(transform: (entries: OutboxEntry[]) => OutboxEntry[]) {
    if (!Storage) return;
    _outboxQueue = _outboxQueue
      .then(() => readOutbox())
      .then((entries) =>
        Storage.setItem(OUTBOX_KEY, JSON.stringify(transform(entries))),
      )
      .catch(() => {});
  }

  function enqueueNativeDispatch(entry: OutboxEntry) {
    if (
      principalConfigured() &&
      (!entry.accountId || entry.accountId !== outboxAccountId())
    )
      return;
    mutateOutbox((entries) => [
      ...entries.filter((e) => e.id !== entry.id),
      entry,
    ]);
  }

  function removeNativeDispatch(id: string) {
    mutateOutbox((entries) => entries.filter((e) => e.id !== id));
  }

  async function loadOutboxStrict(): Promise<OutboxEntry[]> {
    await _outboxQueue;
    if (!Storage) throw new Error("Outbox storage unavailable");
    const accountId = outboxAccountId();
    if (principalConfigured() && !accountId)
      throw new Error("Outbox owner unavailable");
    const rows = await readOutbox();
    if (accountId !== outboxAccountId())
      throw new Error("Outbox owner changed");
    if (!principalConfigured()) return rows.sort((a, b) => a.ts - b.ts);
    const diskOwner = diskOwnerSync();
    return rows
      .filter((row) => (row.accountId ?? diskOwner) === accountId)
      .map((row) => ({ ...row, accountId: accountId ?? undefined }))
      .sort((a, b) => a.ts - b.ts);
  }

  async function loadNativeOutbox(): Promise<OutboxEntry[]> {
    try {
      return await loadOutboxStrict();
    } catch {
      return [];
    }
  }

  return {
    enqueueNativeDispatch,
    removeNativeDispatch,
    loadNativeOutbox,
    loadOutboxStrict,
    outboxQueue: () => _outboxQueue,
  };
}

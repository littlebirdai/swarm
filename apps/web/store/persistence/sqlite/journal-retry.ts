type JournalWrite = {
  accountId: string;
  authEpoch: number;
  key?: string;
  pending?: { key: string; keep: boolean };
  replacesPending?: boolean;
  protectedKeys?: readonly string[];
  write(): Promise<void>;
};

export function createJournalRetry(
  auth: {
    current(): string | null;
    snapshot?(): string | null;
    epoch(): number;
  },
  onFailure: (error: unknown) => void,
  onRecovered: () => void,
) {
  let queued: JournalWrite[] = [];
  let active: Promise<void> | undefined;
  let writing: JournalWrite | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = 1000;
  const current = (entry: JournalWrite) =>
    (auth.current() ?? auth.snapshot?.()) === entry.accountId &&
    auth.epoch() === entry.authEpoch;
  function retry(): Promise<void> {
    if (active) return active;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    active = Promise.resolve()
      .then(async () => {
        while (queued.length) {
          const entry = queued[0]!;
          if (current(entry)) {
            writing = entry;
            try {
              await entry.write();
              onRecovered();
            } catch (error) {
              if (current(entry) && queued[0] === entry) {
                onFailure(error);
                timer = setTimeout(() => void retry(), delay);
                delay = Math.min(delay * 2, 30_000);
                return;
              }
            } finally {
              writing = undefined;
            }
          } else onRecovered();
          if (queued[0] === entry) queued.shift();
        }
        delay = 1000;
      })
      .finally(() => {
        active = undefined;
      });
    return active;
  }

  return {
    retry,
    enqueue(entry: JournalWrite) {
      if (!current(entry)) return Promise.resolve(false);
      if (entry.pending || entry.replacesPending)
        queued = queued.filter((prior) => {
          if (
            prior === writing ||
            prior.accountId !== entry.accountId ||
            prior.authEpoch !== entry.authEpoch ||
            !prior.pending
          )
            return true;
          return (
            !entry.replacesPending && prior.pending.key !== entry.pending?.key
          );
        });
      queued.push(entry);
      return retry().then(() => current(entry) && !queued.includes(entry));
    },
    protectedKeys(accountId: string) {
      return queued
        .filter((entry) => entry.accountId === accountId && current(entry))
        .flatMap((entry) =>
          entry.pending
            ? entry.pending.keep
              ? [entry.pending.key]
              : []
            : (entry.protectedKeys ?? []),
        );
    },
    cancel(accountId: string, key: string) {
      queued = queued.filter(
        (entry) => entry.accountId !== accountId || entry.key !== key,
      );
    },
  };
}

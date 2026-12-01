type JournalWrite = {
  accountId: string;
  authEpoch: number;
  key?: string;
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
            try {
              await entry.write();
            } catch (error) {
              if (current(entry) && queued[0] === entry) {
                onFailure(error);
                timer = setTimeout(() => void retry(), delay);
                delay = Math.min(delay * 2, 30_000);
                return;
              }
            }
          }
          if (queued[0] === entry) queued.shift();
        }
        delay = 1000;
        onRecovered();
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
      queued.push(entry);
      return retry().then(() => current(entry) && !queued.includes(entry));
    },
    cancel(accountId: string, key: string) {
      queued = queued.filter(
        (entry) => entry.accountId !== accountId || entry.key !== key,
      );
    },
  };
}

type JournalWrite = {
  accountId: string;
  authEpoch: number;
  key?: string;
  pendingKey?: string;
  replacesPending?: boolean;
  protectedKeys?: readonly string[];
  outboxPendingKeys?: readonly string[];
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
  let eligible = true;
  let failed = false;
  const current = (entry: JournalWrite) =>
    (auth.current() ?? auth.snapshot?.()) === entry.accountId &&
    auth.epoch() === entry.authEpoch;
  function retry(): Promise<void> {
    if (active) return active;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    active = Promise.resolve().then(async () => {
      try {
        while (queued.length) {
          const entry = queued[0]!;
          if (current(entry)) {
            if (failed && !eligible) return;
            writing = entry;
            try {
              await entry.write();
              failed = false;
              delay = 1000;
              onRecovered();
            } catch (error) {
              if (current(entry) && queued[0] === entry) {
                failed = true;
                onFailure(error);
                if (eligible) {
                  timer = setTimeout(() => void retry(), delay);
                  delay = Math.min(delay * 2, 30_000);
                }
                return;
              }
            } finally {
              writing = undefined;
            }
          } else {
            failed = false;
            onRecovered();
          }
          if (queued[0] === entry) queued.shift();
        }
        delay = 1000;
      } finally {
        active = undefined;
      }
    });
    return active;
  }

  return {
    retry,
    setEligible(value: boolean) {
      if (eligible === value) return;
      eligible = value;
      if (value && queued.length) void retry();
      if (!value && timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
    enqueue(entry: JournalWrite) {
      if (!current(entry)) return Promise.resolve(false);
      if (entry.pendingKey !== undefined || entry.replacesPending)
        queued = queued.filter((prior) => {
          if (
            prior === writing ||
            prior.accountId !== entry.accountId ||
            prior.authEpoch !== entry.authEpoch ||
            prior.pendingKey === undefined
          )
            return true;
          return (
            !entry.replacesPending && prior.pendingKey !== entry.pendingKey
          );
        });
      queued.push(entry);
      return retry().then(() => current(entry) && !queued.includes(entry));
    },
    protectedKeys(accountId: string) {
      return queued
        .filter((entry) => entry.accountId === accountId && current(entry))
        .flatMap((entry) => entry.protectedKeys ?? []);
    },
    outboxPendingKeys(accountId: string) {
      return queued
        .filter((entry) => entry.accountId === accountId && current(entry))
        .flatMap((entry) => entry.outboxPendingKeys ?? []);
    },
    cancel(accountId: string, key: string) {
      queued = queued.filter(
        (entry) => entry.accountId !== accountId || entry.key !== key,
      );
    },
  };
}

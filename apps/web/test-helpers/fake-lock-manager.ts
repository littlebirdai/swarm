type LockOptions = {
  mode?: string;
  ifAvailable?: boolean;
  signal?: AbortSignal;
};

export function fakeLockManager(
  options: { grantLater?: boolean; settleLater?: boolean } = {},
) {
  const shared = new Map<string, number>();
  const exclusive = new Set<string>();
  const waiting: Array<() => void> = [];
  const settling: Array<() => void> = [];
  const busy = (name: string) =>
    (shared.get(name) ?? 0) > 0 || exclusive.has(name);
  const untilGranted = (signal?: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted)
        return reject(new DOMException("Aborted", "AbortError"));
      signal?.addEventListener("abort", () =>
        reject(new DOMException("Aborted", "AbortError")),
      );
      waiting.push(resolve);
    });
  return {
    async request(
      name: string,
      opts: LockOptions,
      cb: (lock: object | null) => unknown,
    ) {
      if (opts.mode === "shared") {
        shared.set(name, (shared.get(name) ?? 0) + 1);
        let result: unknown;
        try {
          if (options.grantLater) await untilGranted(opts.signal);
          result = await cb({});
        } finally {
          shared.set(name, shared.get(name)! - 1);
        }
        if (options.settleLater)
          await new Promise<void>((resolve) => settling.push(resolve));
        return result;
      }
      if (opts.ifAvailable && busy(name)) return cb(null);
      exclusive.add(name);
      try {
        return await cb({});
      } finally {
        exclusive.delete(name);
      }
    },
    grant() {
      for (const go of waiting.splice(0)) go();
    },
    settleNext() {
      settling.shift()?.();
    },
  };
}

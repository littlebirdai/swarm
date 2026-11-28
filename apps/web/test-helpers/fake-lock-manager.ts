export function fakeLockManager() {
  const shared = new Map<string, number>();
  return {
    async request(
      name: string,
      opts: { mode?: string; ifAvailable?: boolean },
      cb: (lock: object | null) => unknown,
    ) {
      if (opts.mode === "shared") {
        shared.set(name, (shared.get(name) ?? 0) + 1);
        try {
          return await cb({});
        } finally {
          shared.set(name, shared.get(name)! - 1);
        }
      }
      return cb(opts.ifAvailable && (shared.get(name) ?? 0) > 0 ? null : {});
    },
  };
}

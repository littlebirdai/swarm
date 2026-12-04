import { cacheEvictionsFor } from "@codecast/client-store/cache-eviction";
import type { CacheStorage } from "@codecast/client-store/persistence/cache-storage";

type Patch = Parameters<CacheStorage["writePatches"]>[0][number];

export type ScheduledEvictions = {
  note(patches: readonly Patch[], state: Record<string, any>): void;
  take(): Record<string, string[]>;
  clear(): void;
};

export function scheduledEvictions(): ScheduledEvictions {
  const pending = new Map<string, Set<string>>();
  return {
    note(patches, state) {
      for (const { path } of patches)
        if (path.length >= 2)
          pending.get(String(path[0]))?.delete(String(path[1]));
      for (const { key, id } of cacheEvictionsFor(patches, state)) {
        let ids = pending.get(key);
        if (!ids) pending.set(key, (ids = new Set()));
        ids.add(id);
      }
    },
    take() {
      const taken = Object.fromEntries(
        [...pending].map(([key, ids]) => [key, [...ids]]),
      );
      pending.clear();
      return taken;
    },
    clear() {
      pending.clear();
    },
  };
}

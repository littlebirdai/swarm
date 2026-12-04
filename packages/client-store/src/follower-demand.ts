import { REPLICATED_STORE_KEYS } from "./client-sync-registry";
import {
  REPLICATION_KEY_GROUPS,
  keysForGroups,
  type ReplicationKeyGroup,
} from "./replication-key-groups";

export const DEMAND_GRACE_MS = 15_000;

const claims = new Map<ReplicationKeyGroup, number>();
const claimListeners = new Set<() => void>();

export function claimKeyGroups(
  groups: readonly ReplicationKeyGroup[],
): () => void {
  for (const group of groups) claims.set(group, (claims.get(group) ?? 0) + 1);
  for (const listener of [...claimListeners]) listener();
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    for (const group of groups) {
      const count = (claims.get(group) ?? 0) - 1;
      if (count > 0) claims.set(group, count);
      else claims.delete(group);
    }
    for (const listener of [...claimListeners]) listener();
  };
}

export type FollowerDemand = {
  wanted(): ReadonlySet<string>;
  released(): ReadonlySet<string>;
  follow(): void;
  hold(): void;
  restored(keys: readonly string[]): void;
  stop(): void;
};

export function createFollowerDemand(opts: {
  initial: readonly ReplicationKeyGroup[];
  announce: () => void;
  evict: (keys: readonly string[]) => void;
  protects: (key: string) => boolean;
  graceMs?: number;
}): FollowerDemand {
  const graceMs = opts.graceMs ?? DEMAND_GRACE_MS;
  const held = new Set<ReplicationKeyGroup>([
    ...opts.initial,
    ...claims.keys(),
  ]);
  const timers = new Map<ReplicationKeyGroup, ReturnType<typeof setTimeout>>();
  const released = new Set<string>();
  let wanted = new Set(keysForGroups(held));
  let following = false;
  let stopped = false;
  let evictRetry: ReturnType<typeof setTimeout> | undefined;

  const rebuild = () => {
    wanted = new Set(keysForGroups(held));
  };
  const evictUnwanted = () => {
    clearTimeout(evictRetry);
    evictRetry = undefined;
    if (stopped || !following) return;
    const unwanted = REPLICATED_STORE_KEYS.filter(
      (key) => !wanted.has(key) && !released.has(key),
    );
    const keys = unwanted.filter((key) => !opts.protects(key));
    if (keys.length < unwanted.length)
      evictRetry = setTimeout(evictUnwanted, graceMs);
    if (!keys.length) return;
    for (const key of keys) released.add(key);
    opts.evict(keys);
  };
  const drop = (group: ReplicationKeyGroup) => {
    timers.delete(group);
    if (stopped || claims.has(group) || !held.has(group)) return;
    const keys = REPLICATION_KEY_GROUPS[group] as readonly string[];
    if (following && keys.some(opts.protects)) {
      schedule(group);
      return;
    }
    held.delete(group);
    rebuild();
    opts.announce();
    if (following) evictUnwanted();
  };
  const schedule = (group: ReplicationKeyGroup) => {
    if (timers.has(group)) return;
    timers.set(
      group,
      setTimeout(() => drop(group), graceMs),
    );
  };
  const onClaims = () => {
    if (stopped) return;
    let added = false;
    for (const group of claims.keys()) {
      const timer = timers.get(group);
      if (timer) {
        clearTimeout(timer);
        timers.delete(group);
      }
      if (held.has(group)) continue;
      held.add(group);
      added = true;
    }
    for (const group of held) if (!claims.has(group)) schedule(group);
    if (!added) return;
    rebuild();
    for (const key of wanted) released.delete(key);
    opts.announce();
  };
  claimListeners.add(onClaims);
  for (const group of held) if (!claims.has(group)) schedule(group);

  return {
    wanted: () => wanted,
    released: () => released,
    follow() {
      following = true;
      evictUnwanted();
    },
    hold() {
      following = false;
      clearTimeout(evictRetry);
      evictRetry = undefined;
    },
    restored(keys) {
      for (const key of keys) released.delete(key);
    },
    stop() {
      stopped = true;
      clearTimeout(evictRetry);
      claimListeners.delete(onClaims);
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
}

let activeDemand: FollowerDemand | null = null;

export function setActiveFollowerDemand(demand: FollowerDemand | null): void {
  activeDemand = demand;
}

export function isReleasedKey(key: string): boolean {
  return activeDemand?.released().has(key) === true;
}

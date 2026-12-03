import { afterEach, expect, jest, test } from "bun:test";
import { REPLICATED_STORE_KEYS } from "../clientSyncRegistry";
import { claimKeyGroups, createFollowerDemand } from "../follower-demand";
import {
  REPLICATION_KEY_GROUPS,
  keysForGroups,
  routeKeyGroups,
} from "../replication-key-groups";

afterEach(() => {
  jest.useRealTimers();
});

test("every replicated key belongs to exactly one key group", () => {
  const grouped = Object.values(REPLICATION_KEY_GROUPS).flat() as string[];
  expect(grouped.length).toBe(new Set(grouped).size);
  expect([...grouped].sort()).toEqual([...REPLICATED_STORE_KEYS].sort());
});

test("each full window joins with its route's keys, far below the whole slice", () => {
  expect(REPLICATED_STORE_KEYS.length).toBe(170);
  expect(keysForGroups([]).length).toBe(55);
  expect(keysForGroups(routeKeyGroups("/conversation/abc")).length).toBe(87);
  expect(keysForGroups(routeKeyGroups("/chat")).length).toBe(58);
  expect(keysForGroups(routeKeyGroups("/tasks")).length).toBe(72);
  expect(keysForGroups(routeKeyGroups("/an-unknown-route")).length).toBe(170);
});

test("a claim adds its group at once and a release drops it after the grace period", () => {
  jest.useFakeTimers();
  const announced: number[] = [];
  const evicted: string[][] = [];
  const demand = createFollowerDemand({
    initial: routeKeyGroups("/conversation/abc"),
    announce: () => announced.push(demand.wanted().size),
    evict: (keys) => evicted.push([...keys]),
    protects: () => false,
    graceMs: 1000,
  });
  try {
    const stay = claimKeyGroups(routeKeyGroups("/conversation/abc"));
    demand.follow();
    expect(demand.wanted().size).toBe(87);
    expect(evicted).toEqual([
      REPLICATED_STORE_KEYS.filter((key) => !demand.wanted().has(key)),
    ]);
    expect(demand.released().size).toBe(170 - 87);

    const work = claimKeyGroups(["work", "docs"]);
    expect(announced).toEqual([104]);
    expect(demand.wanted().has("taskComments")).toBe(true);
    expect(demand.released().has("taskComments")).toBe(false);

    work();
    jest.advanceTimersByTime(999);
    expect(announced).toEqual([104]);
    jest.advanceTimersByTime(1);
    expect(announced).toEqual([104, 88, 87]);
    expect(demand.wanted().has("taskComments")).toBe(false);
    expect(evicted.at(-1)).toEqual(["docDetails"]);
    expect(demand.released().has("taskComments")).toBe(true);
    stay();
  } finally {
    demand.stop();
  }
});

test("a group whose keys hold unacknowledged writes stays until they settle", () => {
  jest.useFakeTimers();
  let pending = true;
  const evicted: string[][] = [];
  const demand = createFollowerDemand({
    initial: [],
    announce: () => {},
    evict: (keys) => evicted.push([...keys]),
    protects: (key) => pending && key === "taskComments",
    graceMs: 1000,
  });
  try {
    demand.follow();
    evicted.length = 0;
    claimKeyGroups(["work"])();
    jest.advanceTimersByTime(1000);
    expect(demand.wanted().has("taskComments")).toBe(true);
    expect(evicted).toEqual([]);
    pending = false;
    jest.advanceTimersByTime(1000);
    expect(demand.wanted().has("taskComments")).toBe(false);
    expect(evicted.flat()).toContain("taskComments");
  } finally {
    demand.stop();
  }
});

test("a promotion holds eviction and forgets only the keys it restored", () => {
  jest.useFakeTimers();
  const evicted: string[][] = [];
  const demand = createFollowerDemand({
    initial: [],
    announce: () => {},
    evict: (keys) => evicted.push([...keys]),
    protects: () => false,
    graceMs: 1000,
  });
  try {
    demand.follow();
    expect(demand.released().size).toBe(170 - 55);
    demand.hold();
    evicted.length = 0;
    claimKeyGroups(["ops"])();
    jest.advanceTimersByTime(1000);
    expect(evicted).toEqual([]);
    const before = demand.released().size;
    const restored = [...demand.released()].slice(0, 3);
    demand.restored(restored);
    expect(demand.released().size).toBe(before - 3);
    for (const key of restored) expect(demand.released().has(key)).toBe(false);
  } finally {
    demand.stop();
  }
});

test("an unwanted key with an unacknowledged write is evicted once the write settles", () => {
  jest.useFakeTimers();
  let pending = true;
  const evicted: string[][] = [];
  const demand = createFollowerDemand({
    initial: [],
    announce: () => {},
    evict: (keys) => evicted.push([...keys]),
    protects: (key) => pending && key === "opsEvents",
    graceMs: 1000,
  });
  try {
    demand.follow();
    expect(evicted.flat()).not.toContain("opsEvents");
    expect(demand.released().has("opsEvents")).toBe(false);
    pending = false;
    jest.advanceTimersByTime(1000);
    expect(evicted.at(-1)).toEqual(["opsEvents"]);
    expect(demand.released().has("opsEvents")).toBe(true);
  } finally {
    demand.stop();
  }
});

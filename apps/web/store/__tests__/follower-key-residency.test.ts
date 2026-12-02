import { afterEach, expect, test } from "bun:test";
import {
  evictFollowerKeys,
  keyHasPendingProtection,
  restoreFollowerKeys,
} from "../follower-key-residency";
import { useInboxStore } from "../inboxStore";
import { initialScope } from "../scope-sync-state";

afterEach(() => {
  useInboxStore.setState(useInboxStore.getInitialState(), true);
});

const id = (tag: string) => tag.padEnd(32, "0");
const row = (tag: string) => ({ _id: id(tag), title: tag, updated_at: 1 });

function diskWith(values: Record<string, unknown>) {
  const reads: string[][] = [];
  return {
    reads,
    loadCache: async (keys?: readonly string[]) => {
      reads.push([...(keys ?? [])]);
      return values;
    },
  };
}

test("a restore before the disk cache is ready reads nothing and reports failure", async () => {
  const disk = diskWith({ opsEvents: { [id("e1")]: row("e1") } });
  const restored = await restoreFollowerKeys(
    ["opsEvents"],
    () => true,
    () => false,
    disk,
    true,
  );
  expect(restored).toBe(false);
  expect(disk.reads).toEqual([]);
  expect(useInboxStore.getState().opsEvents).toEqual({});
});

test("a restore whose window stopped wanting it during the read writes nothing", async () => {
  let current = true;
  const disk = {
    loadCache: async () => {
      current = false;
      return { opsEvents: { [id("e1")]: row("e1") } };
    },
  };
  const restored = await restoreFollowerKeys(
    ["opsEvents"],
    () => current,
    () => true,
    disk,
    true,
  );
  expect(restored).toBe(false);
  expect(useInboxStore.getState().opsEvents).toEqual({});
});

test("a restore leaves keys hydrated on read to their readers", async () => {
  const disk = diskWith({ opsEvents: { [id("e1")]: row("e1") } });
  expect(
    await restoreFollowerKeys(
      ["docDetails", "mySends", "opsEvents"],
      () => true,
      () => true,
      disk,
      true,
    ),
  ).toBe(true);
  expect(disk.reads).toEqual([["opsEvents"]]);
  expect(Object.keys(useInboxStore.getState().opsEvents)).toEqual([id("e1")]);
});

test("a restore drops cached rows that belong to a revoked scope", async () => {
  useInboxStore.setState({
    scopeMachine: {
      "dir:gone": { ...initialScope, state: "revoked", tombstoned: true },
    },
  } as never);
  const disk = diskWith({ taskComments: { [id("c1")]: row("c1") } });
  expect(
    await restoreFollowerKeys(
      ["taskComments"],
      () => true,
      () => true,
      disk,
      true,
    ),
  ).toBe(true);
  expect(useInboxStore.getState().taskComments).toEqual({});
});

test("unsent optimistic rows and comments hold a key in memory", () => {
  const state = useInboxStore.getState();
  state.syncTable("taskComments", [{ ...row("c1"), comments: [] }]);
  expect(keyHasPendingProtection("taskComments")).toBe(false);
  state.syncTable(
    "taskComments",
    [{ ...row("c1"), comments: [{ _id: "draft-comment", body: "Unsent" }] }],
    { isDelta: true },
  );
  expect(keyHasPendingProtection("taskComments")).toBe(true);
  evictFollowerKeys(["taskComments"]);
  useInboxStore.setState({
    opsEvents: { "local-stub": { _id: "local-stub", title: "Stub" } },
  } as never);
  expect(keyHasPendingProtection("opsEvents")).toBe(true);
});

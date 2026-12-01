import { expect, test } from "bun:test";
import {
  createScopeCommitQueue,
  splitProtectedRemovals,
  type ScopeDiskCommit,
} from "./scope-commit";

const input: ScopeDiskCommit = {
  scope: "project:one",
  mode: "settle",
  rows: [],
  cursor: { position: 1, v: 1 },
};

test("commit queue applies in order after persistence and recovers from a failed transaction", async () => {
  const queue = createScopeCommitQueue();
  const gate = Promise.withResolvers<void>();
  const order: string[] = [];
  const context = {
    current: () => true,
    canPersist: () => true,
    readProtection: () => new Set<string>(),
    async write(commit: ScopeDiskCommit) {
      order.push("write " + commit.cursor?.position);
      if (commit.cursor?.position === 1) {
        await gate.promise;
        throw new Error("database abort");
      }
      return splitProtectedRemovals(commit, new Set());
    },
    apply() {
      order.push("apply");
    },
  };
  const first = queue(input, context);
  const second = queue({ ...input, cursor: { position: 2, v: 1 } }, context);
  await Promise.resolve();
  expect(order).toEqual(["write 1"]);
  const rejected = first.catch((error: unknown) => error);
  gate.resolve();
  expect(await rejected).toEqual(new Error("database abort"));
  await second;
  expect(order).toEqual(["write 1", "write 2", "apply"]);
});

test("a solo scope writes only memory", async () => {
  const queue = createScopeCommitQueue();
  let applied = false;
  await queue(input, {
    current: () => true,
    canPersist: () => false,
    readProtection: () => new Set(),
    async write() {
      throw new Error("A solo window must never persist");
    },
    apply() {
      applied = true;
    },
  });
  expect(applied).toBe(true);
});

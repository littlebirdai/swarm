import { expect, test } from "bun:test";
import { createScopeReplicaRuntime } from "./scope-replica-runtime";
import {
  mergeScopeRecords,
  splitProtectedRemovals,
  type ScopeRecords,
} from "./scope-commit";
import type { ScopeEntry } from "./scope-sync-state";

function replica() {
  let records: ScopeRecords = { cursors: {}, tombstones: {}, deferred: {} };
  const scopeMachine: Record<string, ScopeEntry> = {};
  const order: string[] = [];
  const published: unknown[] = [];
  const appliedModes: string[] = [];
  const runtime = createScopeReplicaRuntime(
    {
      read: () => ({ records, scopeMachine }),
      rows: () => ({}),
      viewer: () => "viewer",
      current: () => true,
      canPersist: () => true,
      readProtection: () => new Set(),
      async write(input) {
        order.push("persist");
        return splitProtectedRemovals(input, new Set());
      },
      apply({ scope, next, disk, changes }) {
        order.push("apply");
        appliedModes.push(disk.mode);
        scopeMachine[scope] = next;
        if (disk.tombstone !== undefined)
          records.tombstones = mergeScopeRecords(records.tombstones, {
            [scope]: disk.tombstone,
          });
        if (disk.cursor !== undefined)
          records.cursors = mergeScopeRecords(records.cursors, {
            [scope]: disk.cursor,
          });
        records.deferred = mergeScopeRecords(
          records.deferred,
          changes.deferrals,
        );
      },
      async load() {
        return records;
      },
      restore(nextRecords, entries) {
        records = nextRecords;
        Object.assign(scopeMachine, entries);
      },
      async loadOutboxStrict() {
        return [];
      },
      reconcileOutbox() {},
      holdTee() {
        order.push("hold");
        return () => {
          order.push("release");
        };
      },
      publish(updates) {
        if (updates.length) order.push("publish");
        published.push(...updates);
      },
    },
    1,
  );
  return { runtime, order, published, appliedModes, records: () => records };
}

test("team removal tombstones the directory and its children and clear denial waits for authorized heads", async () => {
  const { runtime, order, records } = replica();
  for (const scope of ["dir:team", "project:project", "channel:channel"])
    runtime.transition(scope, { type: "SUBSCRIBE", now: 1, teamId: "team" });
  order.length = 0;
  await runtime.removeTeam("team");
  expect(Object.keys(records().tombstones)).toEqual([
    "dir:team",
    "project:project",
    "channel:channel",
  ]);
  expect(order).toEqual(
    Array.from({ length: 3 }, () => [
      "hold",
      "persist",
      "apply",
      "release",
      "publish",
    ]).flat(),
  );
  await runtime.addTeam("team");
  expect(runtime.entry("project:project").tombstoned).toBe(true);
  expect(records().tombstones["project:project"]).toEqual({
    denyUntil: null,
    teamId: "team",
  });
  runtime.transition("project:project", {
    type: "SUBSCRIBE",
    now: 2,
    teamId: "team",
  });
  await runtime.handleHead("project:project", { v: 1, position: 0, floor: 0 });
  expect(runtime.entry("project:project")).toMatchObject({
    tombstoned: false,
    state: "live",
  });
  expect(records().tombstones["project:project"]).toBeUndefined();
  expect(records().cursors["project:project"]).toEqual({ position: 0, v: 1 });
});

test("an authorized head refills when its protocol differs from the persisted cursor", async () => {
  const { runtime, records } = replica();
  const scope = "project:project";
  records().cursors[scope] = { position: 7, v: 1 };
  await runtime.restore();
  runtime.transition(scope, { type: "SUBSCRIBE", now: 1, teamId: "team" });
  await runtime.handleHead(scope, { v: 2, position: 9, floor: 0 });
  expect(runtime.entry(scope)).toMatchObject({
    state: "refilling",
    request: { kind: "page", after: null },
    v: 2,
  });
  expect(records().cursors[scope]).toEqual({ position: 7, v: 1 });
});

test.each(["evicted", "pruned"] as const)(
  "releasing a %s deferral publishes and applies the actual removal",
  async (reason) => {
    const { runtime, records, published, appliedModes } = replica();
    const scope = "project:one";
    const key = "tasks:task";
    records().deferred[key] = {
      scope,
      collection: "tasks",
      id: "task",
      reason,
    };
    await runtime.releaseDeferrals([key]);
    expect(records().deferred[key]).toBeUndefined();
    expect(appliedModes).toEqual([reason === "evicted" ? "evicted" : "settle"]);
    expect(published).toEqual([
      {
        key: "tasks",
        kind: "scopeRemoval",
        ids: ["task"],
        scope,
        reason: reason === "evicted" ? "evicted" : "deleted",
        cursor: null,
      },
    ]);
  },
);

test("a SQLite rotation forgets an old cursor even while subscribing", async () => {
  const { runtime, records } = replica();
  const scope = "project:one";
  records().cursors[scope] = { position: 7, v: 1 };
  await runtime.restore();
  runtime.transition(scope, { type: "SUBSCRIBE", now: 1, teamId: "team" });
  const entry = runtime.entry(scope);
  runtime.transition(scope, { type: "SQLITE_ROTATED", attempt: "1.2" });
  expect(runtime.entry(scope)).toBe(entry);
  expect(runtime.cursor(scope)).toBeNull();
});

test("adding a team wakes its revoked scopes even when their denials are already clear", async () => {
  const { runtime, records } = replica();
  records().tombstones = {
    "dir:team": { teamId: "team", denyUntil: 99 },
    "project:one": { teamId: "team", denyUntil: null },
    "channel:other": { teamId: "other", denyUntil: 99 },
  };
  await runtime.restore();
  await runtime.addTeam("team");
  for (const scope of ["dir:team", "project:one"]) {
    expect(runtime.entry(scope)).toMatchObject({
      state: "not_subscribed",
      tombstoned: true,
      denyUntil: null,
    });
  }
  expect(runtime.entry("channel:other")).toMatchObject({
    state: "revoked",
    denyUntil: 99,
  });
});

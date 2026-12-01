import { beforeEach, expect, test } from "bun:test";
import { getFunctionName, type FunctionReference } from "convex/server";
import { useInboxStore } from "../inboxStore";
import { initialScope } from "../scope-sync-state";
import { catchUp } from "../../hooks/use-sync-change-feed";
import { resetInboxReplayLanes } from "../../hooks/inbox-replay-lane";
import { scopeRecordFixture } from "../../test-helpers/scope-replay-fixtures";
import type { PlatformStoreInternals } from "@platform/engine";

const scope = "project:scope1";
const old = "a".repeat(32);
const fresh = "b".repeat(32);
const viewer = "viewer";
const state = useInboxStore.getState;

function client(query: (name: string, args: Record<string, any>) => unknown) {
  return {
    query: async (fn: FunctionReference<"query">, args: Record<string, any>) =>
      query(getFunctionName(fn), args),
  };
}

beforeEach(async () => {
  const runtime = state() as InboxStateWithEngine;
  runtime._setOutbox(null, null, null);
  await runtime._seedOutboxProtection?.(async () => []);
  useInboxStore.setState({
    currentUser: { _id: viewer },
    syncRole: "host",
    scopeMachine: {},
    scopeRecords: scopeRecordFixture({}),
    scopeViewTargets: {},
    syncLogScopeStamps: {},
    removedRows: {},
    tasks: {},
    pending: {},
  } as any);
});

type InboxStateWithEngine = ReturnType<typeof state> & PlatformStoreInternals;

test("a cold project prunes the settled full set and records the floor stamp after commit", async () => {
  useInboxStore.setState({
    tasks: { [old]: { _id: old, home_scope: scope } },
  } as any);
  const calls: string[] = [];
  const convex = client((name, args) => {
    calls.push(name);
    expect(state().scopeRecords.cursors[scope]).toBeUndefined();
    expect(state().syncLogScopeStamps[scope]).toBeUndefined();
    if (name === "syncLog:getHeads") return { a: 1, v: 1, h: [[42, 30]] };
    if (name === "syncLog:scopeSnapshot") {
      expect(args.after).toBeNull();
      return {
        status: "ok",
        v: 1,
        attempt: args.attempt,
        snapshotPosition: 41,
        windowFloor: null,
        done: true,
        next: null,
        pages: [{ table: "tasks", rows: [{ _id: fresh, home_scope: scope }] }],
      };
    }
    expect(name).toBe("syncLog:scopeSettle");
    expect(args).toMatchObject({ anchor: 41, from: 41 });
    expect(state().tasks[fresh]).toBeDefined();
    return {
      status: "ok",
      v: 1,
      attempt: args.attempt,
      last: true,
      head: 42,
      actions: [],
      pending: [],
      lifecycle: [],
    };
  });
  try {
    await catchUp(convex, undefined, { scopes: [scope] });
    expect(calls).toEqual([
      "syncLog:getHeads",
      "syncLog:scopeSnapshot",
      "syncLog:scopeSettle",
    ]);
    expect(state().scopeRecords.cursors[scope]?.position).toBe(42);
    expect(state().scopeMachine[scope].state).toBe("live");
    expect(state().syncLogScopeStamps[scope]).toBeDefined();
    expect(state().tasks[old]).toBeUndefined();
    expect(state().pending[`tasks:${old}`]).toBeUndefined();
  } finally {
    resetInboxReplayLanes(convex);
  }
});

test("unauthenticated heads cannot revoke a warm scope", async () => {
  useInboxStore.setState({
    scopeMachine: { [scope]: { ...initialScope, state: "live" } },
    scopeRecords: scopeRecordFixture({ [scope]: { position: 5, v: 1 } }),
    tasks: { [old]: { _id: old, home_scope: scope } },
  } as any);
  const convex = client(() => ({ a: 0, v: 1 }));
  try {
    await catchUp(convex, undefined, { scopes: [scope] });
    expect(state().scopeRecords.cursors[scope]?.position).toBe(5);
    expect(state().scopeMachine[scope].tombstoned).toBe(false);
    expect(state().tasks[old]).toBeDefined();
  } finally {
    resetInboxReplayLanes(convex);
  }
});

test("unauthenticated by-ID reads park deletion without clearing a cursor", async () => {
  useInboxStore.setState({
    scopeRecords: scopeRecordFixture({ [scope]: { position: 5, v: 1 } }),
    tasks: { [old]: { _id: old, home_scope: scope } },
  } as any);
  const convex = client((name) => {
    if (name === "syncLog:getHeads") return { a: 1, v: 1, h: [[6, 0]] };
    if (name === "syncLog:getRange")
      return {
        actions: [{ op: "delete", entity_type: "tasks", entity_id: old }],
        nextFrom: 6,
        hasMore: false,
      };
    return { status: "unauthenticated" };
  });
  try {
    await catchUp(convex, undefined, { scopes: [scope] });
    expect(state().scopeRecords.cursors[scope]?.position).toBe(5);
    expect(state().scopeMachine[scope].authWait).toBe(true);
    expect(state().tasks[old]).toBeDefined();
    expect(state().pending[`tasks:${old}`]).toBeUndefined();
  } finally {
    resetInboxReplayLanes(convex);
  }
});

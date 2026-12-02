import { expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { createScopeLogFreshness } from "../store/scope-log-freshness";
import { type ScopeRowChange } from "../store/scope-replay-rows";
import {
  initialScope,
  transitionScope,
  type ScopeEvent,
} from "../store/scope-sync-state";
import { createScopeReplay } from "./scope-replay";

const scope = "user:viewer";

function harness(
  initialCursor: number | null,
  read: (name: string, args: Record<string, unknown>) => unknown,
  disowned?: (ids: string[]) => void,
  heldRows: Record<string, Record<string, unknown>> = {},
) {
  let entry = initialScope;
  let cursor = initialCursor;
  let authReady = true;
  let counter = 0;
  const requests: Array<[string, Record<string, unknown>]> = [];
  const commits: ScopeRowChange[][] = [];
  const freshness = createScopeLogFreshness();
  const controller = new AbortController();
  const transition = (key: string, event: ScopeEvent) => {
    expect(key).toBe(scope);
    entry = transitionScope(entry, event);
  };
  const nextAttempt = () => `1.${++counter}`;
  const replay = createScopeReplay(
    {
      async query(
        ref: Parameters<typeof getFunctionName>[0],
        args: Record<string, unknown>,
      ) {
        const name = getFunctionName(ref);
        requests.push([name, args]);
        return read(name, args);
      },
    },
    {
      entry: () => entry,
      cursor: () => cursor,
      transition,
      nextAttempt,
      held: () => heldRows,
      subscribed: () => new Set([scope]),
      viewer: () => "viewer",
      authReady: () => authReady,
      async commit(input) {
        expect(input.current()).toBe(true);
        commits.push(input.rows);
        if (input.cursor !== undefined) cursor = input.cursor;
        freshness.record(
          input.rows.map((row) => `${row.collection}:${row.id}`),
          input.attempt,
        );
        transition(input.scope, input.event);
        return { rows: input.rows };
      },
      revoke: async (key) =>
        transition(key, { type: "MISSING_IN_SWEEP", now: Date.now() }),
      lifecycle: async () => {},
      disowned,
      freshness,
    },
    controller.signal,
  );
  transition(scope, { type: "SUBSCRIBE", now: 0, teamId: null });
  transition(scope, {
    type: "HEAD",
    cursor,
    position: 2,
    floor: 0,
    v: 1,
    attempt: nextAttempt(),
  });
  return {
    requests,
    commits,
    replay,
    freshness,
    entry: () => entry,
    cursor: () => cursor,
    setAuth: (value: boolean) => {
      authReady = value;
    },
    stop: () => controller.abort(),
  };
}

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 500;
  while (!predicate()) {
    if (Date.now() > deadline)
      throw new Error("Scope replay did not reach the expected state");
    await Bun.sleep(1);
  }
}

test("cold replay sends snapshot then settle and stamps after the complete set", async () => {
  const h = harness(null, (name, args) => {
    if (name === "syncLog:scopeSnapshot")
      return {
        status: "ok",
        v: 1,
        attempt: args.attempt,
        snapshotPosition: 1,
        windowFloor: null,
        pages: [{ table: "tasks", rows: [{ _id: "task", user_id: "viewer" }] }],
        next: null,
        done: true,
      };
    if (name === "syncLog:scopeSettle")
      return {
        status: "ok",
        v: 1,
        attempt: args.attempt,
        last: true,
        head: 2,
        actions: [],
        nextFrom: 1,
        pending: [],
        lifecycle: [],
      };
    throw new Error(`Unexpected ${name}`);
  });
  try {
    h.replay.wake(scope);
    await until(() => h.entry().state === "live");
    expect(h.requests.map(([name]) => name)).toEqual([
      "syncLog:scopeSnapshot",
      "syncLog:scopeSettle",
    ]);
    expect(h.requests[1][1]).toMatchObject({ anchor: 1, from: 1 });
    expect(h.commits).toEqual([
      [
        {
          collection: "tasks",
          id: "task",
          row: { _id: "task", user_id: "viewer" },
        },
      ],
      [
        {
          collection: "tasks",
          id: "task",
          row: { _id: "task", user_id: "viewer" },
        },
      ],
    ]);
    expect(h.cursor()).toBe(2);
  } finally {
    h.stop();
  }
});

test("an unauthenticated range parks without advancing and is resent on the auth level", async () => {
  let ranges = 0;
  const h = harness(1, (name) => {
    expect(name).toBe("syncLog:getRange");
    if (++ranges === 1) return { status: "unauthenticated" };
    return { actions: [], hasMore: false, nextFrom: 2 };
  });
  try {
    h.setAuth(false);
    h.replay.wake(scope);
    await until(() => h.entry().authWait);
    expect(h.entry().fails).toBe(0);
    expect(h.cursor()).toBe(1);
    expect(h.commits).toEqual([]);
    h.setAuth(true);
    h.replay.wake(scope);
    await until(() => h.entry().state === "live");
    expect(h.requests.map(([, args]) => args.from)).toEqual([1, 1]);
    expect(h.cursor()).toBe(2);
  } finally {
    h.stop();
  }
});

test("an unauthenticated co-owner re-read cannot advance the range cursor", async () => {
  let readAllowed = false;
  const h = harness(1, (name, args) => {
    if (name === "syncLog:getRange")
      return {
        actions: [
          {
            position: 2,
            entity_type: "session_owner",
            entity_id: "session-owner:conversation",
            op: "scope_removed",
          },
        ],
        hasMore: false,
        nextFrom: 2,
      };
    expect(name).toBe("inboxShelves:getInboxSessionsByIds");
    expect(args.ids).toEqual(["conversation"]);
    return readAllowed
      ? { status: "ok", sessions: [] }
      : { status: "unauthenticated" };
  });
  try {
    h.setAuth(false);
    h.replay.wake(scope);
    await until(() => h.entry().authWait);
    expect(h.cursor()).toBe(1);
    expect(h.commits).toEqual([]);
    readAllowed = true;
    h.setAuth(true);
    h.replay.wake(scope, true);
    await until(() => h.entry().state === "live");
    expect(h.cursor()).toBe(2);
    expect(h.commits).toEqual([
      [{ collection: "sessions", id: "conversation", row: null }],
    ]);
  } finally {
    h.stop();
  }
});

test.each([false, true])(
  "co-owner replay only purges descendants of a removed session (kept=%s)",
  async (kept) => {
    const removed: string[] = [];
    const parent = { _id: "parent", user_id: "viewer" };
    const h = harness(
      1,
      (name) =>
        name === "syncLog:getRange"
          ? {
              actions: [
                {
                  position: 2,
                  entity_type: "session_owner",
                  entity_id: "session-owner:parent",
                  op: "scope_removed",
                },
              ],
              hasMore: false,
              nextFrom: 2,
            }
          : { status: "ok", sessions: kept ? [parent] : [] },
      (ids) => removed.push(...ids),
    );
    try {
      h.replay.wake(scope);
      await until(() => h.entry().state === "live");
      expect(h.commits[0][0].row).toEqual(kept ? parent : null);
      expect(removed).toEqual(kept ? [] : ["parent"]);
    } finally {
      h.stop();
    }
  },
);

test("an inline range whose row was updated by another scope while getHeads was in flight refetches by ID", async () => {
  const heldTask = {
    _id: "task",
    user_id: "viewer",
    title: "Newer from other scope",
  };
  const h = harness(
    1,
    (name, args) => {
      expect(name).toBe("taskWebList:webGetByIds");
      expect(args.ids).toEqual(["task"]);
      return {
        status: "ok",
        items: [{ _id: "task", user_id: "viewer", title: "Authoritative" }],
      };
    },
    undefined,
    { tasks: { task: heldTask } },
  );
  try {
    const startSeq = h.freshness.sequence();
    h.freshness.record(["tasks:task"], "other-scope-attempt");
    h.replay.offer(
      scope,
      {
        from: 1,
        nextFrom: 2,
        actions: [
          {
            position: 2,
            entity_type: "tasks",
            entity_id: "task",
            op: "upsert",
            patch: { title: "Stale inline title" },
          },
        ],
      },
      startSeq,
    );
    await h.replay.drain(scope);
    expect(h.requests.map(([name]) => name)).toEqual([
      "taskWebList:webGetByIds",
    ]);
    expect(h.commits).toEqual([
      [
        {
          collection: "tasks",
          id: "task",
          row: { _id: "task", user_id: "viewer", title: "Authoritative" },
        },
      ],
    ]);
    expect(h.cursor()).toBe(2);
  } finally {
    h.stop();
  }
});

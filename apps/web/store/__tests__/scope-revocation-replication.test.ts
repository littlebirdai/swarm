import { beforeEach, describe, expect, test } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { applyUpdatesToStore } from "../sync-replication";
import { createScopeViewTransport } from "../scope-view-transport";
import { initialScopeSubscriptionState } from "../scope-subscriptions";
import { initialScope } from "../scope-sync-state";
import { scopeRecordFixture } from "../../test-helpers/scope-replay-fixtures";
import type { ReplicationMessage } from "@platform/engine";

const team = "team1";
const scope = `dir:${team}`;
const removed = "a".repeat(32);
const shared = "b".repeat(32);
const viewer = "u1";

const revoked = {
  ...initialScope,
  state: "revoked" as const,
  teamId: team,
  tombstoned: true,
  denyUntil: 301_000,
};
const machine = {
  [scope]: revoked,
  [`user:${viewer}`]: { ...initialScope, state: "live" },
};

beforeEach(() => {
  useInboxStore.setState({
    currentUser: { _id: viewer },
    syncRole: "follower",
    pending: {},
    scopeMachine: {},
    scopeRecords: scopeRecordFixture({}),
    scopeSubscriptions: initialScopeSubscriptionState(),
    removedRows: {},
    scopeViewTargets: {},
    tasks: {
      [removed]: { _id: removed, workspace: `team:${team}` },
      [shared]: { _id: shared, workspace: `team:${team}`, user_id: viewer },
    },
    taskComments: {
      [removed]: { _id: removed, comments: [{ _id: "draft" }] },
    },
  } as any);
});

describe("replicated scope state", () => {
  test("a snapshot tombstone purges a stale protected row and preserves a row with a live claim", () => {
    applyUpdatesToStore([
      { key: "scopeMachine", hasValue: true, value: machine },
    ]);
    const state = useInboxStore.getState();
    expect(state.scopeMachine[scope]).toEqual(revoked);
    expect(state.tasks[removed]).toBeUndefined();
    expect(state.taskComments[removed]).toBeUndefined();
    expect(state.tasks[shared]).toBeDefined();
  });

  test("a follower's mutation cannot send a tombstone or a scope removal", () => {
    applyUpdatesToStore(
      [
        { key: "scopeMachine", hasValue: true, value: machine },
        {
          key: "tasks",
          kind: "scopeRemoval",
          reason: "revoked",
          scope,
          cursor: null,
          ids: [removed],
        },
      ],
      { optimistic: true },
    );
    expect(useInboxStore.getState().scopeMachine).toEqual({});
    expect(useInboxStore.getState().tasks[removed]).toBeDefined();
  });

  test("stopping the scope view transport removes its subscription, timer and listener", async () => {
    const added: string[] = [];
    const removed: string[] = [];
    const hadWindow = "window" in globalThis;
    const previous = (globalThis as any).window;
    (globalThis as any).window = {
      addEventListener: (type: string) => added.push(type),
      removeEventListener: (type: string) => removed.push(type),
    };
    let unsubscribed = 0;
    let posts = 0;
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    const started: unknown[] = [];
    const cleared: unknown[] = [];
    (globalThis as any).setInterval = (fn: () => void, ms: number) => {
      const id = realSetInterval(fn, ms);
      started.push(id);
      return id;
    };
    (globalThis as any).clearInterval = (id: any) => {
      cleared.push(id);
      realClearInterval(id);
    };
    try {
      const transport = createScopeViewTransport({
        selfId: "follower",
        channel: {
          post: () => {
            posts++;
          },
          onMessage: () => () => {},
        } as any,
        getState: () => ({}) as any,
        subscribe: () => () => {
          unsubscribed++;
        },
        onPeerView: () => {},
        onClearPeerViews: () => {},
        heartbeatMs: 5,
      });
      transport.startFollowing();
      transport.stop();
      const after = posts;
      await new Promise((r) => setTimeout(r, 30));
      expect(posts).toBe(after);
      expect(unsubscribed).toBe(1);
      expect(added).toEqual(["pagehide"]);
      expect(removed).toEqual(["pagehide"]);
      expect(started.length).toBe(1);
      expect(cleared).toContain(started[0]);
    } finally {
      (globalThis as any).setInterval = realSetInterval;
      (globalThis as any).clearInterval = realClearInterval;
      if (hadWindow) (globalThis as any).window = previous;
      else delete (globalThis as any).window;
    }
  });
});

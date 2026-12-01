import { missingScopeRows, scopesForEntity } from "../store/scope-replay-rows";
import { expect, test } from "bun:test";
import { createScopeLogFreshness } from "../store/scope-log-freshness";
import {
  composeScopeRows,
  resolveScopeComposition,
  ScopeConflicted,
  ScopeUnauthenticated,
} from "./scope-replay-composition";

function input() {
  const freshness = createScopeLogFreshness();
  return {
    scope: "project:one",
    viewer: "owner",
    attempt: "1.1",
    subscribed: new Set(["project:one", "project:two", "user:owner"]),
    freshness,
    windowFloor: null,
    held: {
      tasks: {
        row: {
          _id: "row",
          user_id: "owner",
          workspace: "team:team",
          project_id: "one",
          title: "old",
        },
      },
    },
    actions: [
      {
        requestStartSeq: freshness.sequence(),
        action: {
          entity_type: "tasks",
          entity_id: "row",
          op: "upsert",
          full: true,
          patch: { title: "stale" },
        },
      },
    ],
  };
}

test("an unheld delete makes a full-cargo upsert go through by IDs", async () => {
  const setup = input();
  setup.freshness.record(["tasks:row"], "1.2");
  expect(composeScopeRows(setup).direct.size).toBe(0);
  const result = await resolveScopeComposition(
    {
      query: async () => ({ status: "ok", items: [] }),
    },
    setup,
    new AbortController().signal,
  );
  expect(result.rows).toEqual([{ collection: "tasks", id: "row", row: null }]);
});

test("a by-ID answer that overlaps another writer is read again", async () => {
  const setup = input();
  setup.actions[0].action.op = "delete";
  let count = 0;
  const result = await resolveScopeComposition(
    {
      query: async () => {
        if (++count === 1) {
          setup.freshness.record(["tasks:row"], "1.2");
          return { status: "ok", items: [] };
        }
        return {
          status: "ok",
          items: [{ ...setup.held.tasks.row, project_id: "two" }],
        };
      },
    },
    setup,
    new AbortController().signal,
  );
  expect(count).toBe(2);
  expect(result.rows[0].row?.project_id).toBe("two");
  expect(result.current()).toBe(true);
});

test("settle prunes absence directly for an exclusive claim and reads a shared claim", async () => {
  const setup = input();
  const held = {
    tasks: {
      row: setup.held.tasks.row,
      exclusive: {
        ...setup.held.tasks.row,
        _id: "exclusive",
        user_id: "someone-else",
      },
    },
  };
  const composition = composeScopeRows({
    ...setup,
    held,
    seen: new Map(),
    actions: [],
  });
  expect([...composition.read.keys()]).toEqual(["tasks:row"]);
  expect([...composition.direct.values()]).toEqual([
    { collection: "tasks", id: "exclusive", row: null },
  ]);
});

test("unauthenticated by IDs does not turn a delete into an omission", async () => {
  const setup = input();
  setup.actions[0].action.op = "delete";
  await expect(
    resolveScopeComposition(
      {
        query: async () => ({ status: "unauthenticated" }),
      },
      setup,
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(ScopeUnauthenticated);
});

test("a continually changing answer fails instead of committing the stale result", async () => {
  const setup = input();
  setup.actions[0].action.op = "delete";
  let reads = 0;
  await expect(
    resolveScopeComposition(
      {
        query: async () => {
          reads++;
          setup.freshness.record(["tasks:row"], "1.2");
          return { status: "ok", items: [] };
        },
      },
      setup,
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(ScopeConflicted);
  expect(reads).toBe(3);
});

test("a reply can check its out-of-window root without caching either message or its sidecars", async () => {
  const parent = { _id: "root", channel_id: "one", created_at: 10 };
  const reply = {
    _id: "reply",
    channel_id: "one",
    created_at: 30,
    thread_root_id: "root",
  };
  const result = await resolveScopeComposition(
    {
      async query(_ref: unknown, { ids }: { ids: string[] }) {
        expect(ids.sort()).toEqual(["reply", "root"]);
        return {
          status: "ok",
          messages: [parent, reply],
          reactions: [{ _id: "reaction", message_id: "root" }],
          threads: [{ root_id: "root", channel_id: "one" }],
          authors: [],
        };
      },
    },
    {
      ...input(),
      scope: "channel:one",
      subscribed: new Set(["channel:one"]),
      windowFloor: 20,
      held: {},
      actions: [
        {
          requestStartSeq: 0,
          action: {
            entity_type: "chat_messages",
            entity_id: "reply",
            op: "upsert",
            parent_id: "root",
          },
        },
      ],
    },
    new AbortController().signal,
  );
  expect(result.rows.filter(({ row }) => row)).toEqual([]);
});

test("an unheld broadcast reply enters the timeline without caching its old root", async () => {
  const parent = { _id: "root", channel_id: "one", created_at: 10 };
  const reply = {
    _id: "reply",
    channel_id: "one",
    created_at: 30,
    thread_root_id: "root",
    broadcast: true,
  };
  const result = await resolveScopeComposition(
    {
      async query(_ref: unknown, { ids }: { ids: string[] }) {
        expect(ids.sort()).toEqual(["reply", "root"]);
        return {
          status: "ok",
          messages: [parent, reply],
          reactions: [],
          threads: [],
          authors: [],
        };
      },
    },
    {
      ...input(),
      scope: "channel:one",
      subscribed: new Set(["channel:one"]),
      windowFloor: 20,
      held: {},
      actions: [
        {
          requestStartSeq: 0,
          action: {
            entity_type: "chat_messages",
            entity_id: "reply",
            op: "upsert",
            parent_id: "root",
          },
        },
      ],
    },
    new AbortController().signal,
  );
  expect(result.rows.filter(({ row }) => row)).toEqual([
    { collection: "chatMessages", id: "reply", row: reply },
  ]);
});

test("an unheld reaction does not fetch or insert its message", async () => {
  const result = await resolveScopeComposition(
    {
      async query(_ref: unknown, { ids }: { ids: string[] }) {
        expect(ids).toEqual(["reaction"]);
        return {
          status: "ok",
          reactions: [{ _id: "reaction", message_id: "root" }],
        };
      },
    },
    {
      ...input(),
      scope: "channel:one",
      subscribed: new Set(["channel:one"]),
      held: {},
      actions: [
        {
          requestStartSeq: 0,
          action: {
            entity_type: "chat_reactions",
            entity_id: "reaction",
            op: "upsert",
            parent_id: "root",
          },
        },
      ],
    },
    new AbortController().signal,
  );
  expect(result.rows).toEqual([]);
});

test("a broadcast reply is in the timeline prune and an ordinary reply is not", () => {
  const row = { channel_id: "one", thread_root_id: "root", created_at: 20 };
  const held = {
    chatMessages: {
      public: { ...row, _id: "public", broadcast: true },
      thread: { ...row, _id: "thread", broadcast: false },
    },
  };
  expect(
    missingScopeRows("channel:one", held, "viewer", new Map(), 10).map(
      ({ id }) => id,
    ),
  ).toEqual(["public"]);
});

test("an ownership flag without a viewer does not claim an empty user scope", () => {
  expect(
    scopesForEntity("sessions", { _id: "session", owned_by_me: true }, ""),
  ).toEqual([]);
});

import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { api, internal } from "./_generated/api";
import type { QueryCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { readScopeSnapshot } from "./lib/scope-snapshot.reads";
import { messagesByIdsRead, reactionsByIdsRead } from "./lib/chat-by-ids.reads";
import { wireBytes } from "./lib/convex-wire.bytes";
import { asUser, countDatabaseReads } from "../test-helpers/database.testkit";
import { seedChatChannel } from "../test-helpers/chat-channel.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import {
  request,
  scopeOf,
  seed,
  type Fixture,
} from "../test-helpers/interest-scope.testkit";

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

const hour = 3_600_000;

async function timelineRows(f: Fixture, count: number, stamp = 1) {
  return f.t.run(async ({ db }) => {
    const ids: Id<"chat_messages">[] = [];
    for (let i = 0; i < count; i++) {
      ids.push(
        await db.insert("chat_messages", {
          user_id: f.owner,
          team_id: f.team,
          channel_id: f.channel,
          content: `line ${i}`,
          timeline: true,
          created_at: stamp,
          updated_at: stamp,
        }),
      );
    }
    return ids;
  });
}

test("settle projects the pending downgrade over drained private cargo", async () => {
  const f = await seed();
  const scope_key = scopeOf(f);
  await f.t.run(async ({ db }) => {
    await db.insert("sync_heads", {
      scope_key,
      position: 1,
      floor: 0,
      updated_at: 1,
    });
    await db.insert("sync_actions", {
      scope_key,
      position: 1,
      entity_type: "tasks",
      entity_id: f.tasks[0],
      op: "upsert",
      ts: 1,
      access_owner: f.owner,
      access_key: `team:${f.team}`,
      patch: { title: "Superseded cargo" },
    });
    await db.insert("sync_outbox", {
      scope_key,
      entity_type: "tasks",
      entity_id: f.tasks[0],
      op: "upsert",
      pending: true,
      revision: 2,
      delivered_revision: 1,
      position: 1,
      updated_at: 2,
      access: { access_owner: f.owner, access_key: `user:${f.owner}` },
      cargo: { patch: { title: "Private cargo" } },
    });
    await db.patch(f.tasks[0], { workspace: `user:${f.owner}` });
  });
  const result = await f.asTeammate.query(api.syncLog.scopeSettle, {
    ...request(scope_key),
    anchor: 0,
    from: 0,
  });
  expect(result).toMatchObject({
    status: "ok",
    last: true,
    actions: [
      {
        entity_type: "tasks",
        entity_id: f.tasks[0],
        op: "delete",
        position: 1,
      },
    ],
    pending: [{ entity_type: "tasks", entity_id: f.tasks[0], op: "delete" }],
    lifecycle: [],
  });
  expect(JSON.stringify(result)).not.toContain("cargo");
  const snapshot = await f.asTeammate.query(api.syncLog.scopeSnapshot, {
    ...request(scope_key),
    after: null,
  });
  if (snapshot.status !== "ok") throw new Error("Expected snapshot");
  expect(
    snapshot.pages
      .find(({ table }) => table === "tasks")
      ?.rows.map(({ _id }) => _id),
  ).not.toContain(f.tasks[0]);
  expect(
    await f.asTeammate.query(api.taskWebList.webGetByIds, {
      ids: [f.tasks[0]],
    }),
  ).toEqual({ status: "ok", items: [] });
});

test("settle includes reply and reaction parents while changes wait for the drain", async () => {
  const f = await seed();
  const { message_id: root } = await f.as.mutation(api.chat.sendMessage, {
    channel_id: f.channel,
    content: "root",
  });
  const { message_id: reply } = await f.as.mutation(api.chat.sendMessage, {
    channel_id: f.channel,
    content: "reply",
    thread_root_id: root,
  });
  await f.as.mutation(api.chat.toggleReaction, {
    message_id: root,
    emoji: "👍",
  });
  const result = await f.as.query(api.syncLog.scopeSettle, {
    ...request(`channel:${f.channel}`),
    anchor: 0,
    from: 0,
  });
  expect(result).toMatchObject({
    status: "ok",
    last: true,
    actions: [],
    lifecycle: [],
    pending: expect.arrayContaining([
      expect.objectContaining({
        entity_type: "chat_messages",
        entity_id: reply,
        parent_id: root,
        op: "upsert",
      }),
      expect.objectContaining({
        entity_type: "chat_reactions",
        parent_id: root,
        op: "upsert",
      }),
    ]),
  });
});

test("settle keeps pending lifecycle events in revision order", async () => {
  const f = await seed();
  const scope_key = `user:${f.owner}`;
  await f.t.run(({ db }) =>
    db.insert("sync_outbox", {
      scope_key,
      entity_type: "scope",
      entity_id: f.team,
      op: "scope_added",
      pending: true,
      revision: 3,
      delivered_revision: 0,
      position: 0,
      updated_at: 3,
      events: [
        { op: "scope_added", revision: 1 },
        { op: "scope_removed", revision: 2 },
        { op: "scope_added", revision: 3 },
      ],
    }),
  );
  const result = await f.as.query(api.syncLog.scopeSettle, {
    ...request(scope_key),
    anchor: 0,
    from: 0,
  });
  expect(result).toMatchObject({
    status: "ok",
    last: true,
    pending: [],
    lifecycle: [
      {
        entity_type: "scope",
        entity_id: f.team,
        events: ["scope_added", "scope_removed", "scope_added"],
      },
    ],
  });
});

test("same-time timeline rows cross a page boundary once and match chat by-ID rows", async () => {
  const f = await seed();
  const ids = await timelineRows(f, 101);
  const args = request(`channel:${f.channel}`);
  const first = await f.as.query(api.syncLog.scopeSnapshot, {
    ...args,
    after: null,
  });
  if (first.status !== "ok" || !first.next)
    throw new Error("Expected two pages");
  expect(first.next.s).toHaveLength(100);
  expect(first.pages[0].rows.map(({ _id }) => _id)).toEqual(first.next.s);
  const second = await f.as.query(api.syncLog.scopeSnapshot, {
    ...args,
    after: first.next,
  });
  if (second.status !== "ok") throw new Error("Expected continuation");
  expect(second).toMatchObject({ done: true, windowFloor: null });
  expect(
    [...first.pages[0].rows, ...second.pages[0].rows]
      .map(({ _id }) => _id)
      .sort(),
  ).toEqual([...ids].sort());
  const { rows, extra } = first.pages[0];
  const byIds = await f.as.query(api.chat.messagesByIds, {
    ids: rows.map(({ _id }) => _id),
  });
  expect<unknown>(byIds).toEqual({
    status: "ok",
    messages: rows,
    ...extra,
    missing: [],
  });
});

test("plan pages stop at 25 and strip the same denylisted fields as by-ID reads", async () => {
  const f = await seed();
  await f.t.run(async ({ db }) => {
    const rows = fixtureRows(db, "plan-page-limit");
    for (let i = 0; i < 21; i++) {
      await rows.plan(f.owner, {
        workspace: `team:${f.team}`,
        home_scope: scopeOf(f),
        project_id: f.main,
        progress_log: [{ timestamp: 1, entry: "Private detail" }],
      });
    }
  });
  const args = request(scopeOf(f));
  let after: unknown = null;
  const counts: number[] = [];
  do {
    const page = await f.as.query(api.syncLog.scopeSnapshot, {
      ...args,
      after,
    });
    if (page.status !== "ok") throw new Error("Expected snapshot page");
    const plans = page.pages.find(({ table }) => table === "plans")?.rows;
    if (plans) {
      counts.push(plans.length);
      expect(plans.every((plan) => !("progress_log" in plan))).toBe(true);
      expect(
        await f.as.query(api.plans.webGetByIds, {
          ids: plans.map(({ _id }) => _id),
        }),
      ).toEqual({ status: "ok", plans });
    }
    after = page.next;
  } while (after);
  expect(counts).toEqual([25, 1]);
});

test("snapshot task and doc joins use the scope's membership read", async () => {
  const f = await seed();
  await f.t.run(async ({ db }) => {
    for (const id of [...f.tasks, ...f.docs.slice(0, 4)])
      await db.patch(id, { plan_id: f.plans[0] });
    await db.patch(f.plans[0], { user_id: f.teammate });
  });
  await f.t.run(async (ctx) => {
    const { db, reads } = countDatabaseReads(ctx.db);
    const auth = {
      getUserIdentity: async () => ({ subject: `${f.owner}|session` }),
    } as QueryCtx["auth"];
    const result = await readScopeSnapshot({ ...ctx, db, auth } as QueryCtx, {
      ...request(scopeOf(f)),
      after: null,
    });
    if (result.status !== "ok") throw new Error("Expected snapshot");
    const tasks =
      result.pages.find(({ table }) => table === "tasks")?.rows ?? [];
    const docs = result.pages.find(({ table }) => table === "docs")?.rows ?? [];
    expect(tasks.filter(({ plan }) => plan?._id === f.plans[0])).toHaveLength(
      6,
    );
    expect(docs.filter(({ plan_short_id }) => plan_short_id)).toHaveLength(4);
    expect(reads.filter((table) => table === "team_memberships")).toHaveLength(
      1,
    );
  });
});

test("snapshot extras consume the response limit and move a whole message to the next page", async () => {
  const f = await seed();
  const [first, second] = await timelineRows(f, 2);
  await f.t.run(async ({ db }) => {
    for (const message_id of [first, second]) {
      for (let i = 0; i < 100; i++)
        await db.insert("chat_reactions", {
          channel_id: f.channel,
          message_id,
          user_id: f.owner,
          emoji: "😃".repeat(800),
          created_at: i,
        });
    }
  });
  const args = request(`channel:${f.channel}`);
  const page = await f.as.query(api.syncLog.scopeSnapshot, {
    ...args,
    after: null,
  });
  if (page.status !== "ok" || !page.next)
    throw new Error("Expected an extras continuation");
  expect(page.pages[0].rows).toHaveLength(1);
  expect(page.pages[0].extra?.reactions).toHaveLength(100);
  expect(wireBytes(page)).toBeLessThanOrEqual(512 * 1024);
  const next = await f.as.query(api.syncLog.scopeSnapshot, {
    ...args,
    after: page.next,
  });
  if (next.status !== "ok") throw new Error("Expected snapshot continuation");
  expect(next.done).toBe(true);
  expect(next.pages[0].rows).toHaveLength(1);
  expect(next.pages[0].rows[0]._id).not.toBe(page.pages[0].rows[0]._id);
  expect(next.pages[0].extra?.reactions).toHaveLength(100);
});

test("an exhausted extra scan returns a partial immediately without fetching the next row", async () => {
  const f = await seed();
  const [older] = await timelineRows(f, 1, 1);
  const [large] = await timelineRows(f, 1, 2);
  await f.t.run(async ({ db }) => {
    for (let i = 0; i < 1000; i++)
      await db.insert("chat_reactions", {
        channel_id: f.channel,
        message_id: large,
        user_id: f.owner,
        emoji: "👍",
        created_at: i,
      });
  });
  const args = request(`channel:${f.channel}`);
  const first = await f.t.run(async (ctx) => {
    let seen = 0;
    const db = {
      ...ctx.db,
      query: (table: string) => {
        const query = ctx.db.query(table as "chat_messages");
        if (table !== "chat_messages") return query;
        return {
          ...query,
          withIndex: (name: "by_channel_timeline", builder: any) => {
            const indexed = query.withIndex(name, builder);
            return {
              order: (order: "desc") => ({
                async *[Symbol.asyncIterator]() {
                  for await (const row of indexed.order(order)) {
                    seen++;
                    yield row;
                  }
                },
              }),
            };
          },
        };
      },
    } as typeof ctx.db;
    const result = await readScopeSnapshot(
      {
        ...ctx,
        db,
        auth: {
          getUserIdentity: async () => ({ subject: `${f.owner}|session` }),
        },
      } as any,
      { ...args, after: null },
    );
    expect(seen).toBe(1);
    return result;
  });
  if (first.status !== "ok" || !first.next)
    throw new Error("Expected continuation after the partial row");
  expect(first.pages).toEqual([
    { table: "chat_timeline", rows: [{ _id: large, partial: true }] },
  ]);
  expect(
    await f.as.query(api.syncLog.scopeSnapshot, { ...args, after: first.next }),
  ).toMatchObject({
    status: "ok",
    done: true,
    pages: [{ table: "chat_timeline", rows: [{ _id: older }] }],
  });
});

test("owner and assignee pages both name a self-assigned task", async () => {
  const f = await seed();
  await f.t.run(({ db }) => db.patch(f.personalTask, { assignee: f.owner }));
  const args = request(`user:${f.owner}`);
  const matches: string[] = [];
  let after: unknown = null;
  do {
    const page = await f.as.query(api.syncLog.scopeSnapshot, {
      ...args,
      after,
    });
    if (page.status !== "ok") throw new Error("Expected snapshot");
    for (const table of page.pages) {
      if (table.rows.some(({ _id }) => _id === f.personalTask))
        matches.push(table.table);
    }
    after = page.next;
  } while (after);
  expect(matches).toEqual(["tasks", "assigned_tasks"]);
});

test("conversation admission uses the fixed 30-day floor and latest inbox activity", async () => {
  const now = Date.now();
  jest.setSystemTime(now - 31 * 24 * hour);
  const f = await seed();
  const ids = await f.t.run(async ({ db }) => {
    const rows = fixtureRows(db, "snapshot-conversation-ages");
    return Promise.all([
      rows.conversation(f.outsider, { updated_at: now - 31 * 24 * hour }),
      rows.conversation(f.outsider, {
        updated_at: now - 30 * 24 * hour,
        status: "completed",
      }),
      rows.conversation(f.outsider, {
        updated_at: now - 31 * 24 * hour,
        inbox_dismissed_at: now - hour,
      }),
      rows.conversation(f.teammate, { updated_at: now }),
    ]);
  });
  jest.setSystemTime(now);
  const page = await asUser(f.t, f.outsider).query(api.syncLog.scopeSnapshot, {
    ...request(`user:${f.outsider}`),
    after: null,
  });
  if (page.status !== "ok") throw new Error("Expected snapshot");
  expect(page.windowFloor).toBe(now - 30 * 24 * hour);
  expect(
    page.pages.flatMap(({ rows }) => rows.map(({ _id }) => _id)).sort(),
  ).toEqual([ids[1], ids[2]].sort());
});

test("chat by-ID caps and channel access apply once per channel for both kinds", async () => {
  const f = await seed();
  const ids = await timelineRows(f, 101);
  const reactionIds = await f.t.run(async ({ db }) => {
    const reactions: Id<"chat_reactions">[] = [];
    for (const message_id of ids)
      reactions.push(
        await db.insert("chat_reactions", {
          message_id,
          channel_id: f.channel,
          user_id: f.owner,
          emoji: "👍",
          created_at: 1,
        }),
      );
    return reactions;
  });
  await expect(f.as.query(api.chat.messagesByIds, { ids })).rejects.toThrow(
    /100/,
  );
  await expect(
    f.as.query(api.chat.reactionsByIds, { ids: reactionIds }),
  ).rejects.toThrow(/100/);
  await f.t.run(async (ctx) => {
    for (const read of [
      (context: any) => messagesByIdsRead(context, { ids: ids.slice(0, 100) }),
      (context: any) =>
        reactionsByIdsRead(context, { ids: reactionIds.slice(0, 100) }),
    ]) {
      const { db, reads } = countDatabaseReads(ctx.db);
      const reply = await read({
        ...ctx,
        db,
        auth: {
          getUserIdentity: async () => ({ subject: `${f.owner}|session` }),
        },
      });
      expect(reply).toMatchObject({ status: "ok", missing: [] });
      expect(
        reads.filter((table) => table === "team_memberships"),
      ).toHaveLength(1);
    }
  });
});

test("chat by-ID reads return each requested row once", async () => {
  const f = await seed();
  const [message] = await timelineRows(f, 1);
  const reaction = await f.t.run(({ db }) =>
    db.insert("chat_reactions", {
      message_id: message,
      channel_id: f.channel,
      user_id: f.owner,
      emoji: "👍",
      created_at: 1,
    }),
  );
  const messages = await f.as.query(api.chat.messagesByIds, {
    ids: [message, message, message],
  });
  expect(messages).toMatchObject({ status: "ok", missing: [] });
  expect(
    messages.status === "ok" ? messages.messages.map((row) => row._id) : [],
  ).toEqual([message]);
  const reactions = await f.as.query(api.chat.reactionsByIds, {
    ids: [reaction, reaction],
  });
  expect(reactions).toMatchObject({ status: "ok", missing: [] });
  expect(
    reactions.status === "ok" ? reactions.reactions.map((row) => row._id) : [],
  ).toEqual([reaction]);
  await expect(
    f.as.query(api.chat.messagesByIds, {
      ids: Array.from({ length: 101 }, () => message),
    }),
  ).rejects.toThrow(/100/);
});

test("community and DM scopes use the same channel rules as by-ID reads", async () => {
  const f = await seed();
  const ids = await f.t.run(async ({ db }) => {
    const community = await seedChatChannel(db, {
      team_id: f.team,
      kind: "community",
      name: "Square",
      created_by: f.owner,
      created_at: 1,
    });
    const dm = await seedChatChannel(db, {
      team_id: f.team,
      kind: "dm",
      name: "DM",
      created_by: f.owner,
      created_at: 1,
    });
    await db.insert("chat_channel_members", {
      channel_id: dm,
      user_id: f.owner,
      added_by: f.owner,
      added_at: 1,
    });
    const root = (channel_id: Id<"chat_channels">) =>
      db.insert("chat_messages", {
        channel_id,
        user_id: f.owner,
        team_id: f.team,
        content: "line",
        timeline: true,
        created_at: 1,
        updated_at: 1,
      });
    return {
      community,
      dm,
      publicId: await root(community),
      privateId: await root(dm),
    };
  });
  const scopes = [`channel:${ids.community}`, `channel:${ids.dm}`];
  expect(await f.as.query(api.syncLog.getHeads, { scopes })).toMatchObject({
    h: [
      [0, 0],
      [0, 0],
    ],
  });
  for (const client of [f.asTeammate, asUser(f.t, f.outsider)]) {
    expect(await client.query(api.syncLog.getHeads, { scopes })).toMatchObject({
      h: [[0, 0], null],
    });
    expect(
      await client.query(api.chat.messagesByIds, {
        ids: [ids.publicId, ids.privateId],
      }),
    ).toMatchObject({
      status: "ok",
      messages: [{ _id: ids.publicId }],
      missing: [ids.privateId],
    });
  }
});

test("a reply-as-anchor refreshes timeline placement and leaves a long thread out of the timeline", async () => {
  const f = await seed();
  const [root] = await timelineRows(f, 1, 500);
  const ids = await f.t.run(async ({ db }) => {
    const bot = await fixtureRows(db, "scope-anchor").user({ is_bot: true });
    const anchor = await db.insert("anchors", {
      scope_type: "team",
      team_id: f.team,
      bot_user_id: bot,
      host_user_id: f.owner,
      name: "Anchor",
      status: "active",
      created_at: 1,
    });
    const waiting = await db.insert("chat_messages", {
      team_id: f.team,
      channel_id: f.channel,
      user_id: bot,
      agent_anchor_id: anchor,
      timeline: true,
      author_kind: "agent",
      agent_status: "listening",
      content: "",
      created_at: 1,
      updated_at: 1,
    });
    for (let i = 0; i < 600; i++)
      await db.insert("chat_messages", {
        team_id: f.team,
        channel_id: f.channel,
        user_id: f.owner,
        thread_root_id: root,
        timeline: false,
        content: "reply",
        created_at: i + 501,
        updated_at: i + 501,
      });
    return { waiting };
  });
  await f.as.mutation(api.chat.replyAsAnchor, {
    message_id: ids.waiting,
    content: "Answer",
  });
  const args = request(`channel:${f.channel}`);
  const page = await f.as.query(api.syncLog.scopeSnapshot, {
    ...args,
    after: null,
  });
  if (page.status !== "ok") throw new Error("Expected snapshot");
  expect(page.pages[0].rows.map(({ _id }) => _id)).toEqual([ids.waiting, root]);
  expect(page.pages[0].extra?.threads).toMatchObject([
    { root_id: root, reply_count: 25, reply_capped: true },
  ]);
});

test("signals folding repairs drifted comment counts and admin deletion emits only a task delete", async () => {
  const f = await seed();
  const id = f.tasks[0];
  const shortId = await f.t.run(async ({ db }) => {
    for (const stamp of [1, 2])
      await db.insert("task_comments", {
        task_id: id,
        text: "Moved 1 report (key) to ct-7",
        author: "line",
        comment_type: "note",
        created_at: stamp,
      });
    await db.patch(id, { comment_count: 700 });
    return (await db.get(id))!.short_id;
  });
  expect(
    await f.t.mutation(internal.signals.foldMoveNotes, { project_id: f.main }),
  ).toEqual({ folded: 2, problems: 1 });
  expect(await f.t.run(({ db }) => db.get(id))).toMatchObject({
    comment_count: 1,
    last_comment_at: 1,
  });
  const scope_key = scopeOf(f);
  const slot = () =>
    f.t.run(({ db }) =>
      db
        .query("sync_outbox")
        .withIndex("by_scope_entity", (q) =>
          q.eq("scope_key", scope_key).eq("entity_id", id),
        )
        .unique(),
    );
  const before = await slot();
  await f.t.mutation(internal.taskWebUpdate.adminDeleteTask, {
    short_id: shortId,
  });
  expect(await f.t.run(({ db }) => db.get(id))).toBeNull();
  expect(await slot()).toMatchObject({
    op: "delete",
    revision: before!.revision + 1,
  });
  const settle = await f.as.query(api.syncLog.scopeSettle, {
    ...request(scope_key),
    anchor: 0,
    from: 0,
  });
  expect(settle).toMatchObject({
    pending: [{ entity_type: "tasks", entity_id: id, op: "delete" }],
  });
  expect(
    await f.t.run(({ db }) =>
      db
        .query("task_comments")
        .withIndex("by_task_id", (q) => q.eq("task_id", id))
        .collect(),
    ),
  ).toEqual([]);
});

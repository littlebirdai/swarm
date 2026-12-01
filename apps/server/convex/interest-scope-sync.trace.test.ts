import {
  request,
  scopeOf,
  seed,
  type Fixture,
} from "../test-helpers/interest-scope.testkit";
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { convexToJson } from "convex/values";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { recomputeWorkspaceForConversation } from "./lib/access";
import { makeChangeTrackedDb } from "./changeLog";
import { asUser, requireFixture } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

type HomeTable = "tasks" | "docs";

async function shortId(f: Fixture, id: Id<"tasks">) {
  return f.t.run(async (ctx) => (await ctx.db.get(id))!.short_id);
}

async function head(f: Fixture, scope: string) {
  const reply = await f.as.query(api.syncLog.getHeads, { scopes: [scope] });
  return reply.h[0]?.[0] ?? 0;
}

async function pendingSlots(f: Fixture, scope?: string) {
  return f.t.run((ctx) =>
    scope
      ? ctx.db
          .query("sync_outbox")
          .withIndex("by_scope_pending", (q) =>
            q.eq("scope_key", scope).eq("pending", true),
          )
          .collect()
      : ctx.db
          .query("sync_outbox")
          .withIndex("by_pending", (q) => q.eq("pending", true))
          .collect(),
  );
}

async function drainAll(f: Fixture, scope?: string) {
  for (const slot of await pendingSlots(f, scope))
    await f.t.mutation(internal.syncOutbox.drain, { id: slot._id });
}

async function readScope(
  f: Fixture,
  table: string,
  scope: string,
  between?: (page: number) => Promise<void>,
) {
  const seen: string[] = [];
  const pageBytes: number[] = [];
  let after: unknown = null;
  let pages = 0;
  do {
    const reply = await f.as.query(api.syncLog.scopeSnapshot, {
      ...request(scope),
      after,
    });
    if (reply.status !== "ok") throw new Error(JSON.stringify(reply));
    seen.push(
      ...reply.pages
        .filter((page) => page.table === table)
        .flatMap((page) => page.rows.map((row) => String(row._id))),
    );
    pageBytes.push(JSON.stringify(convexToJson(reply)).length);
    after = reply.next;
    if (between) await between(pages);
    pages++;
    if (pages > 150) throw new Error("Snapshot did not advance");
  } while (after);
  return { seen, pages, pageBytes };
}

async function settle(f: Fixture, scope: string, anchor: number) {
  const ops = new Map<string, string>();
  const rangeOnly = new Map<string, string>();
  const cargo = new Map<string, boolean>();
  let from = anchor;
  for (;;) {
    const reply = await f.as.query(api.syncLog.scopeSettle, {
      ...request(scope),
      anchor,
      from,
    });
    if (reply.status !== "ok") throw new Error(JSON.stringify(reply));
    for (const action of reply.actions) {
      ops.set(action.entity_id, action.op);
      rangeOnly.set(action.entity_id, action.op);
      cargo.set(action.entity_id, !!action.patch);
    }
    if (reply.last) {
      for (const slot of reply.pending) ops.set(slot.entity_id, slot.op);
      return { ops, rangeOnly, cargo };
    }
    expect(reply.nextFrom).toBeGreaterThan(from);
    from = reply.nextFrom;
  }
}

function compose(seen: Iterable<string>, ops: Map<string, string>) {
  const result = new Set(seen);
  for (const [id, op] of ops) {
    if (op === "upsert") result.add(id);
    else result.delete(id);
  }
  return result;
}

async function truth(f: Fixture, table: HomeTable, homeScope: string) {
  const ids = await f.t.run(async (ctx) => {
    const rows = await ctx.db
      .query(table)
      .filter((q) => q.eq(q.field("home_scope"), homeScope))
      .collect();
    return rows.map((row) => String(row._id));
  });
  return new Set(ids);
}

async function logUpserts(f: Fixture, scope: string) {
  const ids = await f.t.run(async (ctx) => {
    const rows = await ctx.db
      .query("sync_actions")
      .withIndex("by_scope_position", (q) => q.eq("scope_key", scope))
      .collect();
    return rows
      .filter((row) => row.op === "upsert")
      .map((row) => row.entity_id);
  });
  return new Set(ids);
}

const sorted = (s: Iterable<string>) => [...s].sort();
describe("interest-scope sync observed traces", () => {
  test("a save opens an outbox slot at position 0; the head moves only when the drain runs", async () => {
    const f = await seed();
    const scope = scopeOf(f);
    const before = await head(f, scope);
    await f.as.mutation(api.taskWebUpdate.webUpdate, {
      short_id: await shortId(f, f.tasks[0]),
      title: "Renamed",
    });
    const slots = await pendingSlots(f, scope);
    expect(slots.map((s) => [s.entity_id, s.op, s.position])).toEqual([
      [String(f.tasks[0]), "upsert", 0],
    ]);
    expect(await head(f, scope)).toBe(before);
    await drainAll(f, scope);
    expect(await head(f, scope)).toBe(before + 1);
    expect(await pendingSlots(f, scope)).toEqual([]);
  });

  test("a task moved between keyset pages is missed or kept by the pages; the paged settle with pending slots is exact before the drain", async () => {
    const f = await seed();
    const scope = scopeOf(f);
    const anchor = await head(f, scope);
    await f.t.run(async ({ db }) => {
      const rows = fixtureRows(db, "task-pagination");
      for (let i = 0; i < 101; i++) {
        await rows.task(f.owner, {
          project_id: f.main,
          workspace: `team:${f.team}`,
          home_scope: scope,
        });
      }
    });
    const { seen } = await readScope(f, "tasks", scope, (page) =>
      page === 0
        ? (async () => {
            await f.as.mutation(api.taskWebUpdate.webUpdate, {
              short_id: await shortId(f, f.tasks[0]),
              project_id: String(f.other),
            });
            await f.as.mutation(api.taskWebUpdate.webUpdate, {
              short_id: await shortId(f, f.early),
              project_id: String(f.main),
            });
          })()
        : Promise.resolve(),
    );
    const expected = await truth(f, "tasks", scope);
    expect(seen).toContain(String(f.tasks[0]));
    expect(seen).not.toContain(String(f.early));
    expect(sorted(seen)).not.toEqual(sorted(expected));

    const beforeDrain = await settle(f, scope, anchor);
    expect(await head(f, scope)).toBe(anchor);
    expect(sorted(compose(seen, beforeDrain.rangeOnly))).not.toEqual(
      sorted(expected),
    );
    expect(sorted(compose(seen, beforeDrain.ops))).toEqual(sorted(expected));

    await drainAll(f);
    const afterDrain = await settle(f, scope, anchor);
    expect(sorted(compose(seen, afterDrain.rangeOnly))).toEqual(
      sorted(expected),
    );
  });

  test("a doc deleted after its page stays in the pages; the settle read removes it", async () => {
    const f = await seed();
    const scope = scopeOf(f);
    const anchor = await head(f, scope);
    const { seen, pages } = await readScope(f, "docs", scope, async (page) => {
      if (page === 0)
        await f.as.mutation(api.docs.remove, {
          api_token: f.token,
          id: f.docs[0],
        });
    });
    expect(pages).toBe(11);
    expect(seen).toHaveLength(130);
    expect(seen).toContain(String(f.docs[0]));

    const expected = await truth(f, "docs", scope);
    expect(expected.size).toBe(129);
    const read = await settle(f, scope, anchor);
    expect(read.rangeOnly.size).toBe(0);
    expect(sorted(compose(seen, read.ops))).toEqual(sorted(expected));
  });

  test("keyset pages that close at a byte cap resume without skipping or repeating a row", async () => {
    const f = await seed();
    const scope = scopeOf(f);
    await f.t.run(async ({ db }) => {
      for (const id of f.docs.slice(0, 13))
        await db.patch(id, { title: "é".repeat(28_000) });
    });
    const { seen, pages, pageBytes } = await readScope(f, "docs", scope);
    expect(pages).toBeGreaterThan(11);
    expect(pageBytes.every((bytes) => bytes <= 512 * 1024)).toBe(true);
    expect(new Set(seen).size).toBe(seen.length);
    expect(sorted(seen)).toEqual(sorted(await truth(f, "docs", scope)));
  });

  test("the settle read projects actions and pending slots for the caller", async () => {
    const f = await seed();
    const scope = scopeOf(f);
    const anchor = await head(f, scope);
    await f.as.mutation(api.taskWebUpdate.webUpdate, {
      short_id: await shortId(f, f.tasks[1]),
      title: "Renamed",
    });
    await f.as.mutation(api.taskWebUpdate.webUpdate, {
      short_id: await shortId(f, f.tasks[2]),
      title: "Renamed",
    });
    await drainAll(f, scope);
    await f.as.mutation(api.taskWebUpdate.webUpdate, {
      short_id: await shortId(f, f.tasks[3]),
      title: "Renamed",
    });
    const owner = await settle(f, scope, anchor);
    const outsider = await asUser(f.t, f.outsider).query(
      api.syncLog.scopeSettle,
      { ...request(scope), anchor, from: anchor },
    );
    const changed = [f.tasks[1], f.tasks[2], f.tasks[3]].map(String);
    expect(sorted(owner.ops.keys())).toEqual(sorted(changed));
    expect([...owner.ops.values()].every((op) => op === "upsert")).toBe(true);
    expect(outsider).toEqual({ status: "revoked", attempt: "test.1" });
    const drained = [f.tasks[1], f.tasks[2]].map(String);
    expect(drained.every((id) => owner.cargo.get(id) === true)).toBe(true);
  });

  test("the user scope log holds owned rows in every workspace and tasks assigned by others", async () => {
    const f = await seed();
    const userScope = `user:${f.owner}`;
    await f.as.mutation(api.taskWebUpdate.webUpdate, {
      short_id: await shortId(f, f.tasks[0]),
      title: "Team task",
    });
    await f.as.mutation(api.taskWebUpdate.webUpdate, {
      short_id: await shortId(f, f.personalTask),
      title: "Personal task",
    });
    await f.as.mutation(api.docs.webUpdate, {
      id: f.dirDoc,
      title: "Team doc",
    });
    await f.asTeammate.mutation(api.taskWebUpdate.webUpdate, {
      short_id: await shortId(f, f.teammateTask),
      assignee: String(f.owner),
    });
    await drainAll(f);

    const written = [f.tasks[0], f.personalTask, f.dirDoc, f.teammateTask].map(
      String,
    );
    expect(sorted(await logUpserts(f, userScope))).toEqual(sorted(written));

    const owned = await readScope(f, "tasks", userScope);
    const assigned = await readScope(f, "assigned_tasks", userScope);
    const projectedDocs = await readScope(f, "docs", userScope);
    expect(owned.seen).not.toContain(String(f.teammateTask));
    expect(assigned.seen).toEqual([String(f.teammateTask)]);
    const covered = new Set([
      ...owned.seen,
      ...assigned.seen,
      ...projectedDocs.seen,
    ]);
    expect(written.every((id) => covered.has(id))).toBe(true);
  });

  test("a team row without a project fans to its dir scope, and projects carry that home scope", async () => {
    const f = await seed();
    const dirScope = `dir:${f.team}`;
    await f.as.mutation(api.docs.webUpdate, {
      id: f.dirDoc,
      title: "Team doc",
    });
    await drainAll(f);
    expect(sorted(await logUpserts(f, dirScope))).toEqual([String(f.dirDoc)]);
    const { seen } = await readScope(f, "docs", dirScope);
    expect(seen).toEqual([String(f.dirDoc)]);
    const projects = await f.t.run((ctx) => ctx.db.query("projects").collect());
    expect(projects.every((p) => p.home_scope === dirScope)).toBe(true);
    expect((await readScope(f, "projects", dirScope)).seen).toHaveLength(2);
  });

  test("chat messages advance the channel head only when their slots drain", async () => {
    const f = await seed();
    for (let i = 0; i < 9; i++)
      await f.as.mutation(api.chat.sendMessage, {
        channel_id: f.channel,
        content: `message ${i + 1}`,
      });
    const scope = `channel:${f.channel}`;
    const { messages, actions, slots } = await f.t.run(async (ctx) => ({
      messages: await ctx.db
        .query("chat_messages")
        .withIndex("by_channel_created", (q) => q.eq("channel_id", f.channel))
        .collect(),
      actions: await ctx.db
        .query("sync_actions")
        .withIndex("by_scope_position", (q) => q.eq("scope_key", scope))
        .collect(),
      slots: await ctx.db
        .query("sync_outbox")
        .withIndex("by_scope_entity", (q) => q.eq("scope_key", scope))
        .collect(),
    }));
    expect(messages).toHaveLength(9);
    expect(messages.every((m) => m.home_scope === scope)).toBe(true);
    expect(actions).toEqual([]);
    expect(slots).toHaveLength(9);
    expect(await head(f, scope)).toBe(0);
    await drainAll(f, scope);
    expect(await head(f, scope)).toBe(9);
    expect((await readScope(f, "chat_timeline", scope)).seen).toHaveLength(9);
  });

  test("the heads reply grows with the digits of its positions", async () => {
    const f = await seed();
    const scope = `user:${f.owner}`;
    const bytes = async (position: number, floor: number) => {
      await f.t.run(async (ctx) => {
        const row = await ctx.db
          .query("sync_heads")
          .withIndex("by_scope", (q) => q.eq("scope_key", scope))
          .unique();
        if (row) await ctx.db.patch(row._id, { position, floor });
        else
          await ctx.db.insert("sync_heads", {
            scope_key: scope,
            position,
            floor,
            updated_at: 1,
          });
      });
      const reply = await f.as.query(api.syncLog.getHeads, { scopes: [scope] });
      return JSON.stringify(convexToJson(reply)).length;
    };
    const small = await bytes(1, 0);
    expect(small).toBe(25);
    expect(await bytes(1234, 0)).toBe(small + 3);
    expect(await bytes(1234567, 1200000)).toBe(small + 12);
    expect(await bytes(1_000_000_000, 999_000_000)).toBeLessThanOrEqual(96);
  });

  test("byIds distinguishes unauthenticated from authorized absence", async () => {
    const f = await seed();
    const signedOut = await f.t.query(api.taskWebList.webGetByIds, {
      ids: [String(f.tasks[0])],
    });
    expect(signedOut).toEqual({ status: "unauthenticated" });
    expect(
      await f.t.query(api.docs.webGetByIds, { ids: [String(f.docs[0])] }),
    ).toEqual({ status: "unauthenticated" });
    expect(
      await f.t.query(api.plans.webGetByIds, { ids: [String(f.plans[0])] }),
    ).toEqual({ status: "unauthenticated" });
    expect(
      await f.t.query(api.projects.webGetByIds, { ids: [String(f.main)] }),
    ).toEqual({ status: "unauthenticated" });
    expect(
      await f.t.query(api.inboxShelves.getInboxSessionsByIds, {
        ids: [String(f.conversation)],
      }),
    ).toEqual({ status: "unauthenticated" });
    const signedIn = await f.as.query(api.taskWebList.webGetByIds, {
      ids: [String(f.tasks[0])],
    });
    expect(signedIn.status).toBe("ok");
    expect(signedIn.items).toHaveLength(1);
  });

  test("comment repair and workspace recompute use the interceptor for derived fields", async () => {
    const f = await seed();
    const scope = scopeOf(f);
    const stamps = (id: Id<"tasks">) =>
      f.t.run(async (ctx) => {
        const task = (await ctx.db.get(id))!;
        return {
          last_comment_at: task.last_comment_at,
          updated_at: task.updated_at,
          home_scope: task.home_scope,
        };
      });
    const before = await stamps(f.tasks[0]);
    const { comment_id, conversation_id } = await f.t.run(async (ctx) => ({
      comment_id: await ctx.db.insert("task_comments", {
        task_id: f.tasks[0],
        author: "line",
        comment_type: "note",
        text: "the agent chose to stay quiet",
        created_at: 1,
      }),
      conversation_id: await ctx.db.insert("conversations", {
        user_id: f.owner,
        session_id: "repair-session",
        agent_type: "claude_code",
        started_at: 1,
        updated_at: 1,
        message_count: 0,
        is_private: true,
        status: "active",
      }),
    }));
    await f.t.mutation(internal.taskCommentRepair.restoreSessionAuthor, {
      comment_id,
      conversation_id,
      expected_text: "the agent chose to stay quiet",
      dry_run: false,
    });
    const after = await stamps(f.tasks[0]);
    const lastCommentAt = requireFixture(
      after.last_comment_at,
      "a comment timestamp",
    );
    expect(lastCommentAt).not.toBe(before.last_comment_at);
    expect(after.updated_at).toBe(lastCommentAt);
    expect(
      (await pendingSlots(f, scope)).map((s) => [s.entity_id, s.op]),
    ).toEqual([[String(f.tasks[0]), "upsert"]]);

    const linked = await f.t.run(async (ctx) => {
      const conversation = await ctx.db.insert("conversations", {
        user_id: f.owner,
        team_id: f.team,
        session_id: "linked-session",
        agent_type: "claude_code",
        started_at: 1,
        updated_at: 1,
        message_count: 0,
        is_private: false,
        team_visibility: "full",
        auto_shared: true,
        status: "active",
      });
      await ctx.db.patch(f.tasks[1], {
        created_from_conversation: conversation,
        first_linked_conversation: conversation,
        workspace: `user:${f.owner}`,
        home_scope: `user:${f.owner}`,
      });
      const moved = await recomputeWorkspaceForConversation(
        { ...ctx, db: makeChangeTrackedDb(ctx.db) },
        (await ctx.db.get(conversation))!,
      );
      const task = (await ctx.db.get(f.tasks[1]))!;
      return { moved, task };
    });
    expect(linked.moved).toBe(1);
    expect(linked.task.workspace).toBe(`team:${f.team}`);
    expect(linked.task.home_scope).toBe(`project:${f.main}`);
  });
});

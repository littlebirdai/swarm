import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { convexToJson } from "convex/values";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";

const PREVIOUS_FLAG = process.env.SWARM_INTEREST_SCOPES;

beforeEach(() => {
  process.env.SWARM_INTEREST_SCOPES = "1";
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
  if (PREVIOUS_FLAG === undefined) delete process.env.SWARM_INTEREST_SCOPES;
  else process.env.SWARM_INTEREST_SCOPES = PREVIOUS_FLAG;
});

type Fixture = Awaited<ReturnType<typeof seed>>;

async function seed() {
  const t = serverTest();
  const ids = await t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, "interest-scope-sync-trace");
    const owner = await rows.user({ name: "Owner" });
    const team = await rows.team({ name: "Team", features: { chat: true } });
    await rows.membership(owner, team, { role: "admin" });
    const workspace = `team:${team}`;
    const project = (title: string) =>
      ctx.db.insert("projects", {
        user_id: owner,
        team_id: team,
        workspace,
        title,
        status: "active",
        created_at: 1,
        updated_at: 1,
      });
    const other = await project("Other");
    const main = await project("Main");
    const home = (pid: Id<"projects">) => ({
      team_id: team,
      workspace,
      project_id: pid,
      home_scope: `project:${pid}`,
    });
    const early = await rows.task(owner, home(other));
    const tasks = [];
    for (let i = 0; i < 6; i++) tasks.push(await rows.task(owner, home(main)));
    const docs = [];
    for (let i = 0; i < 130; i++) docs.push(await rows.doc(owner, home(main)));
    for (let i = 0; i < 5; i++) await rows.plan(owner, home(main));
    const channel = await ctx.db.insert("chat_channels", {
      team_id: team,
      name: "general",
      kind: "public",
      workspace,
      created_by: owner,
      created_at: 1,
      updated_at: 1,
    });
    const token = "trace-token";
    await rows.token(owner, token);
    return { owner, team, main, other, early, tasks, docs, channel, token };
  });
  return { t, ...ids, as: asUser(t, ids.owner) };
}

const scopeOf = (f: Fixture) => `project:${f.main}`;

async function shortId(f: Fixture, id: Id<"tasks">) {
  return f.t.run(async (ctx) => (await ctx.db.get(id))!.short_id);
}

async function head(f: Fixture, scope: string) {
  const reply = await f.as.query(api.syncLog.getHeads, { scopes: [scope] });
  return reply.heads.find((h) => h.scope_key === scope)?.position ?? 0;
}

async function pendingSlots(f: Fixture, scope: string) {
  return f.t.run((ctx) =>
    ctx.db
      .query("sync_outbox")
      .withIndex("by_scope_pending", (q) =>
        q.eq("scope_key", scope).eq("pending", true),
      )
      .collect(),
  );
}

async function drainAll(f: Fixture, scope: string) {
  for (const slot of await pendingSlots(f, scope))
    await f.t.mutation(internal.syncOutbox.drain, { id: slot._id });
}

async function page(
  f: Fixture,
  table: "tasks" | "docs",
  cursor: string | null,
  numItems: number,
) {
  return f.t.run(async (ctx) => {
    const result = await ctx.db
      .query(table)
      .withIndex("by_project_id", (q) => q.eq("project_id", f.main))
      .paginate({ numItems, cursor });
    return {
      ids: result.page.map((row) => String(row._id)),
      cursor: result.continueCursor,
      done: result.isDone,
    };
  });
}

async function settle(f: Fixture, scope: string, anchor: number) {
  const read = await f.t.run(async (ctx) => {
    const ops = new Map<string, "upsert" | "delete">();
    const actions = await ctx.db
      .query("sync_actions")
      .withIndex("by_scope_position", (q) =>
        q.eq("scope_key", scope).gt("position", anchor),
      )
      .collect();
    for (const a of actions)
      if (a.op === "upsert" || a.op === "delete") ops.set(a.entity_id, a.op);
    const rangeOnly = new Map(ops);
    const slots = await ctx.db
      .query("sync_outbox")
      .withIndex("by_scope_pending", (q) =>
        q.eq("scope_key", scope).eq("pending", true),
      )
      .collect();
    for (const s of slots)
      if (s.op === "upsert" || s.op === "delete") ops.set(s.entity_id, s.op);
    return { ops: [...ops], rangeOnly: [...rangeOnly] };
  });
  return { ops: new Map(read.ops), rangeOnly: new Map(read.rangeOnly) };
}

function compose(seen: Set<string>, ops: Map<string, string>) {
  const result = new Set(seen);
  for (const [id, op] of ops) {
    if (op === "upsert") result.add(id);
    else result.delete(id);
  }
  return result;
}

async function truth(f: Fixture, table: "tasks" | "docs") {
  const ids = await f.t.run(async (ctx) => {
    const rows = await ctx.db
      .query(table)
      .withIndex("by_project_id", (q) => q.eq("project_id", f.main))
      .collect();
    return rows.map((row) => String(row._id));
  });
  return new Set(ids);
}

const sorted = (s: Set<string>) => [...s].sort();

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

  test("a task moved between pages is missed or kept by the pages; the settle read with pending slots is exact before the drain", async () => {
    const f = await seed();
    const scope = scopeOf(f);
    const anchor = await head(f, scope);
    const first = await page(f, "tasks", null, 3);
    expect(first.ids).toEqual(f.tasks.slice(0, 3).map(String));

    await f.as.mutation(api.taskWebUpdate.webUpdate, {
      short_id: await shortId(f, f.tasks[0]),
      project_id: String(f.other),
    });
    await f.as.mutation(api.taskWebUpdate.webUpdate, {
      short_id: await shortId(f, f.early),
      project_id: String(f.main),
    });

    const seen = new Set(first.ids);
    let cursor: string | null = first.cursor;
    for (let done = first.done; !done;) {
      const next = await page(f, "tasks", cursor, 3);
      next.ids.forEach((id) => seen.add(id));
      cursor = next.cursor;
      done = next.done;
    }
    const expected = await truth(f, "tasks");
    expect(seen.has(String(f.tasks[0]))).toBe(true);
    expect(seen.has(String(f.early))).toBe(false);
    expect(sorted(seen)).not.toEqual(sorted(expected));

    const beforeDrain = await settle(f, scope, anchor);
    expect(await head(f, scope)).toBe(anchor);
    expect(sorted(compose(seen, beforeDrain.rangeOnly))).not.toEqual(
      sorted(expected),
    );
    expect(sorted(compose(seen, beforeDrain.ops))).toEqual(sorted(expected));

    await drainAll(f, scope);
    const afterDrain = await settle(f, scope, anchor);
    expect(sorted(compose(seen, afterDrain.rangeOnly))).toEqual(
      sorted(expected),
    );
  });

  test("a doc deleted after its page stays in the pages; the settle read removes it", async () => {
    const f = await seed();
    const scope = scopeOf(f);
    const anchor = await head(f, scope);
    const seen = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    for (let done = false; !done; pages++) {
      const next = await page(f, "docs", cursor, 12);
      next.ids.forEach((id) => seen.add(id));
      cursor = next.cursor;
      done = next.done;
      if (pages === 0)
        await f.as.mutation(api.docs.remove, {
          api_token: f.token,
          id: f.docs[0],
        });
    }
    expect(pages).toBe(11);
    expect(seen.size).toBe(130);
    expect(seen.has(String(f.docs[0]))).toBe(true);

    const expected = await truth(f, "docs");
    expect(expected.size).toBe(129);
    const read = await settle(f, scope, anchor);
    expect(read.rangeOnly.size).toBe(0);
    expect(sorted(compose(seen, read.ops))).toEqual(sorted(expected));
  });

  test("chat messages never reach the change log, so channel scopes have no positions", async () => {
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
    expect(slots).toEqual([]);
    expect(await head(f, scope)).toBe(0);
  });

  test("the heads reply grows with the digits of its positions", async () => {
    const f = await seed();
    const scope = scopeOf(f);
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
    expect(await bytes(1234, 0)).toBe(small + 3);
    expect(await bytes(1234567, 1200000)).toBe(small + 12);
  });
});

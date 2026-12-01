import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { makeChangeTrackedDb } from "./changeLog";
import { wireBytes } from "./lib/convex-wire.bytes";
import { asUser } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import { request, scopeOf, seed } from "../test-helpers/interest-scope.testkit";

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe("interest-scope server boundaries", () => {
  test("snapshot and settle distinguish auth, protocol restart, revocation and retention", async () => {
    const f = await seed();
    const scope = scopeOf(f);
    const read = { ...request(scope), after: null };
    const settleArgs = { ...request(scope), anchor: 0, from: 0 };
    const restart = { status: "restart", v: 1, attempt: read.attempt } as const;
    expect(await f.t.query(api.syncLog.scopeSnapshot, read)).toEqual({
      status: "unauthenticated",
      attempt: read.attempt,
    });
    expect(await f.t.query(api.syncLog.scopeSettle, settleArgs)).toEqual({
      status: "unauthenticated",
      attempt: read.attempt,
    });
    expect(
      await f.as.query(api.syncLog.scopeSnapshot, { ...read, v: 0 }),
    ).toEqual(restart);
    expect(
      await f.as.query(api.syncLog.scopeSnapshot, { ...read, after: { t: 9 } }),
    ).toEqual(restart);
    expect(
      await f.as.query(api.syncLog.scopeSettle, { ...settleArgs, v: 0 }),
    ).toEqual(restart);
    expect(
      await f.as.query(api.syncLog.scopeSettle, { ...settleArgs, from: 1 }),
    ).toEqual(restart);
    await f.t.run(({ db }) =>
      db.insert("sync_heads", {
        scope_key: scope,
        position: 3,
        floor: 2,
        updated_at: 1,
      }),
    );
    expect(
      await f.as.query(api.syncLog.scopeSettle, { ...settleArgs, from: 3 }),
    ).toEqual({ status: "resync", attempt: read.attempt });

    const first = await f.asTeammate.query(api.syncLog.scopeSnapshot, read);
    expect(first).toMatchObject({
      status: "ok",
      snapshotPosition: 3,
      done: false,
    });
    await f.t.run(async ({ db }) => {
      const membership = await db
        .query("team_memberships")
        .withIndex("by_user_id", (q) => q.eq("user_id", f.teammate))
        .unique();
      await db.delete(membership!._id);
    });
    if (first.status !== "ok") throw new Error("Expected snapshot");
    expect(
      await f.asTeammate.query(api.syncLog.scopeSnapshot, {
        ...read,
        after: first.next,
      }),
    ).toEqual({ status: "revoked", attempt: read.attempt });
    expect(
      await f.asTeammate.query(api.syncLog.scopeSettle, settleArgs),
    ).toEqual({ status: "revoked", attempt: read.attempt });
  });

  test("work mutations stamp a project's directory home on write", async () => {
    const f = await seed();
    await f.as.mutation(api.projects.webCreate, {
      title: "New project",
      workspace: "team",
      team_id: f.team,
    });
    const scope = `dir:${f.team}`;
    const page = await f.as.query(api.syncLog.scopeSnapshot, {
      ...request(scope),
      after: null,
    });
    if (page.status !== "ok") throw new Error("Expected snapshot");
    expect(
      page.pages.find(({ table }) => table === "projects")?.rows,
    ).toContainEqual(
      expect.objectContaining({ title: "New project", home_scope: scope }),
    );
  });

  test("settle pages drained actions before reading pending and rejects an oversized pending set", async () => {
    const f = await seed();
    const scope = scopeOf(f);
    const args = { ...request(scope), anchor: 0, from: 0 };
    const slots = await f.t.run(async ({ db }) => {
      await db.insert("sync_heads", {
        scope_key: scope,
        position: 201,
        floor: 0,
        updated_at: 1,
      });
      const slots = [];
      for (let i = 0; i < 501; i++) {
        const entity_id = `row-${i}`;
        if (i < 201)
          await db.insert("sync_actions", {
            scope_key: scope,
            position: i + 1,
            entity_type: "tasks",
            entity_id,
            op: "delete",
            ts: 1,
          });
        slots.push(
          await db.insert("sync_outbox", {
            scope_key: scope,
            entity_type: "tasks",
            entity_id,
            op: "upsert",
            revision: 1,
            delivered_revision: 0,
            pending: true,
            position: 0,
            updated_at: 1,
          }),
        );
      }
      return slots;
    });
    const first = await f.as.query(api.syncLog.scopeSettle, args);
    expect(first).toMatchObject({ status: "ok", nextFrom: 200, last: false });
    expect(first).not.toHaveProperty("pending");
    const next = { ...args, from: 200 };
    expect(await f.as.query(api.syncLog.scopeSettle, next)).toEqual({
      status: "busy",
      attempt: args.attempt,
    });
    await f.t.run(({ db }) => db.delete(slots[0]));
    const last = await f.as.query(api.syncLog.scopeSettle, next);
    expect(last).toMatchObject({
      status: "ok",
      nextFrom: 201,
      head: 201,
      last: true,
    });
    expect(last.status === "ok" && last.last && last.pending.length).toBe(500);
  });

  test("settle sends a final pending batch on its own page when the envelope would exceed one MiB", async () => {
    const f = await seed();
    const scope_key = scopeOf(f);
    await f.t.run(async ({ db }) => {
      await db.insert("sync_heads", {
        scope_key,
        position: 64,
        floor: 0,
        updated_at: 1,
      });
      for (let i = 0; i < 64; i++) {
        await db.insert("sync_actions", {
          scope_key,
          position: i + 1,
          entity_type: "tasks",
          entity_id: `action-${i}`,
          op: "upsert",
          ts: 1,
          access_owner: f.owner,
          patch: { text: "é".repeat(8070) },
        });
      }
      for (let i = 0; i < 400; i++) {
        await db.insert("sync_outbox", {
          scope_key,
          entity_type: "tasks",
          entity_id: `pending-${i}`,
          op: "upsert",
          revision: 1,
          delivered_revision: 0,
          pending: true,
          position: 0,
          updated_at: 1,
        });
      }
    });
    const args = { ...request(scope_key), anchor: 0 };
    const first = await f.as.query(api.syncLog.scopeSettle, {
      ...args,
      from: 0,
    });
    expect(first).toMatchObject({ status: "ok", last: false, nextFrom: 64 });
    expect(wireBytes(first)).toBeLessThanOrEqual(1024 * 1024);
    const last = await f.as.query(api.syncLog.scopeSettle, {
      ...args,
      from: 64,
    });
    expect(last).toMatchObject({
      status: "ok",
      last: true,
      head: 64,
      actions: [],
    });
    expect(last.status === "ok" && last.last && last.pending.length).toBe(400);
  });

  test("a scan-only page resumes, preserving the conversation window across calls", async () => {
    const now = Date.now();
    const old = now - 31 * 86400000;
    jest.setSystemTime(old);
    const f = await seed();
    const args = request(`user:${f.outsider}`);
    await f.t.run(async ({ db }) => {
      const rows = fixtureRows(db, "scope-old-sessions");
      for (let i = 0; i < 1001; i++) {
        await rows.conversation(f.outsider, { updated_at: old });
      }
    });
    jest.setSystemTime(now);
    const client = asUser(f.t, f.outsider);
    const first = await client.query(api.syncLog.scopeSnapshot, {
      ...args,
      after: null,
    });
    if (first.status !== "ok") throw new Error("Expected snapshot");
    expect(first.done).toBe(false);
    expect(first.next).not.toBeNull();
    expect(first.pages).toEqual([]);
    const second = await client.query(api.syncLog.scopeSnapshot, {
      ...args,
      after: first.next,
    });
    expect(second).toMatchObject({
      status: "ok",
      pages: [],
      done: true,
      windowFloor: first.windowFloor,
    });
  });

  test("the loaded-byte ceiling pages through large documents whose returned rows are thin", async () => {
    const f = await seed();
    const large = f.docs.slice(0, 10);
    await f.t.run(async ({ db }) => {
      for (const id of large)
        await db.patch(id, { content: "a".repeat(900 * 1024) });
    });
    const args = request(scopeOf(f));
    const first = await f.as.query(api.syncLog.scopeSnapshot, {
      ...args,
      after: null,
    });
    if (first.status !== "ok") throw new Error("Expected snapshot");
    const ids = first.pages
      .find(({ table }) => table === "docs")
      ?.rows.map(({ _id }) => _id);
    expect(ids).toEqual(large.slice(0, 9));
    const second = await f.as.query(api.syncLog.scopeSnapshot, {
      ...args,
      after: first.next,
    });
    if (second.status !== "ok")
      throw new Error("Expected snapshot continuation");
    expect(second.pages[0].rows[0]._id).toBe(large[9]);
  });

  test("chat actions and byIds cover silent, visible, tombstoned and deleted rows with parents", async () => {
    const f = await seed();
    const scope = `channel:${f.channel}`;
    const { message_id: root } = await f.as.mutation(api.chat.sendMessage, {
      channel_id: f.channel,
      content: "root",
    });
    const reply: Id<"chat_messages"> = await f.t.run(async (ctx) => {
      const db = makeChangeTrackedDb(ctx.db);
      return db.insert("chat_messages", {
        channel_id: f.channel,
        team_id: f.team,
        user_id: f.owner,
        thread_root_id: root,
        content: "",
        author_kind: "agent",
        agent_status: "listening",
        created_at: 2,
        updated_at: 2,
      });
    });
    const update = (patch: Record<string, unknown>) =>
      f.t.run((ctx) => makeChangeTrackedDb(ctx.db).patch(reply, patch));
    const action = async () =>
      await f.t.run(({ db }) =>
        db
          .query("sync_actions")
          .withIndex("by_scope_entity", (q) =>
            q.eq("scope_key", scope).eq("entity_id", reply),
          )
          .unique(),
      );
    expect(await action()).toBeNull();
    await update({ updated_at: 3 });
    expect(await action()).toBeNull();
    await update({ content: "working", agent_status: "thinking" });
    expect(await action()).toMatchObject({
      op: "upsert",
      full: true,
      parent_id: root,
      patch: { content: "working", timeline: false },
    });
    let response = await f.as.query(api.chat.messagesByIds, {
      ids: [root, reply],
    });
    expect(response).toMatchObject({
      status: "ok",
      threads: [{ root_id: root, channel_id: f.channel, reply_count: 1 }],
    });
    await update({ broadcast: true, agent_status: "passed", deleted_at: 4 });
    expect(await action()).toMatchObject({
      op: "upsert",
      parent_id: root,
      patch: { deleted_at: 4, timeline: true },
    });
    response = await f.as.query(api.chat.messagesByIds, { ids: [root, reply] });
    expect(response).toMatchObject({
      status: "ok",
      threads: [],
      messages: [{ _id: root }, { _id: reply, deleted_at: 4 }],
    });
    await update({ deleted_at: undefined });
    expect(await action()).toMatchObject({ op: "delete", parent_id: root });
    expect(await action()).not.toHaveProperty("patch");
    expect(
      await f.as.query(api.chat.messagesByIds, { ids: [reply] }),
    ).toMatchObject({ status: "ok", messages: [], missing: [reply] });
    await update({ agent_status: "done" });
    await f.t.run((ctx) => makeChangeTrackedDb(ctx.db).delete(reply));
    expect(await action()).toMatchObject({ op: "delete", parent_id: root });

    const reaction: Id<"chat_reactions"> = await f.t.run((ctx) =>
      makeChangeTrackedDb(ctx.db).insert("chat_reactions", {
        channel_id: f.channel,
        message_id: root,
        user_id: f.owner,
        emoji: "👍",
        created_at: 1,
      }),
    );
    expect(await f.t.query(api.chat.messagesByIds, { ids: [root] })).toEqual({
      status: "unauthenticated",
    });
    expect(
      await f.t.query(api.chat.reactionsByIds, { ids: [reaction] }),
    ).toEqual({ status: "unauthenticated" });
    expect(
      await asUser(f.t, f.outsider).query(api.chat.reactionsByIds, {
        ids: [reaction],
      }),
    ).toEqual({ status: "ok", reactions: [], missing: [reaction] });
    expect(
      await f.as.query(api.chat.messagesByIds, { ids: [root] }),
    ).toMatchObject({ reactions: [{ _id: reaction }] });
    await f.t.run((ctx) =>
      makeChangeTrackedDb(ctx.db).patch(reaction, { emoji: "👋" }),
    );
    expect(
      await f.as.query(api.chat.reactionsByIds, { ids: [reaction] }),
    ).toMatchObject({
      reactions: [{ _id: reaction, emoji: "👋" }],
      missing: [],
    });
    await f.t.run((ctx) => makeChangeTrackedDb(ctx.db).delete(reaction));
    const range = await f.as.query(api.syncLog.getRange, {
      scope_key: scope,
      from: 0,
      cargo: true,
    });
    expect(range).toMatchObject({
      actions: expect.arrayContaining([
        expect.objectContaining({
          entity_id: reaction,
          entity_type: "chat_reactions",
          op: "delete",
          parent_id: root,
        }),
      ]),
    });
  });

  test("the channel window stops after 500 admitted timeline rows", async () => {
    const f = await seed();
    const ids = await f.t.run(async ({ db }) => {
      const ids = [];
      for (let i = 0; i < 501; i++)
        ids.push(
          await db.insert("chat_messages", {
            channel_id: f.channel,
            team_id: f.team,
            user_id: f.owner,
            content: "root",
            timeline: true,
            created_at: i,
            updated_at: i,
          }),
        );
      await db.insert("chat_messages", {
        channel_id: f.channel,
        team_id: f.team,
        user_id: f.owner,
        content: "",
        timeline: true,
        author_kind: "agent",
        agent_status: "listening",
        created_at: 502,
        updated_at: 502,
      });
      return ids;
    });
    const args = request(`channel:${f.channel}`);
    const seen = [];
    let after: unknown = null;
    let floor: number | null = null;
    do {
      const page = await f.as.query(api.syncLog.scopeSnapshot, {
        ...args,
        after,
      });
      if (page.status !== "ok") throw new Error("Expected snapshot");
      seen.push(
        ...page.pages.flatMap((entry) => entry.rows.map((row) => row._id)),
      );
      after = page.next;
      floor = page.windowFloor;
    } while (after);
    expect(seen).toEqual(ids.slice(1).reverse());
    expect(floor).toBe(1);
  });

  test("comment insertion, replacement and deletion update counts and the surviving timestamp", async () => {
    const f = await seed();
    const task_id = f.tasks[0];
    await f.t.run(async (ctx) => {
      const db = makeChangeTrackedDb(ctx.db);
      const comment = {
        task_id,
        author: "Owner",
        comment_type: "note",
        text: "note",
      };
      const first = await db.insert("task_comments", {
        ...comment,
        created_at: 10,
      });
      const second = await db.insert("task_comments", {
        ...comment,
        created_at: 20,
      });
      expect(await db.get(task_id)).toMatchObject({ comment_count: 2 });
      await db.replace(second, { ...comment, created_at: 30 });
      expect(await db.get(task_id)).toMatchObject({ comment_count: 2 });
      await db.delete(second);
      expect(await db.get(task_id)).toMatchObject({
        comment_count: 1,
        last_comment_at: 10,
      });
      await db.delete(first);
      expect(await db.get(task_id)).toMatchObject({ comment_count: 0 });
      expect(await db.get(task_id)).not.toHaveProperty("last_comment_at");
      await db.delete(task_id);
      await db.insert("task_comments", { ...comment, created_at: 40 });
      expect(await db.get(task_id)).toBeNull();
    });
  });
  test("snapshot and byIds use the same work and inbox row shapes", async () => {
    const f = await seed();
    const pages = new Map<string, any[]>();
    let after: unknown = null;
    do {
      const page = await f.as.query(api.syncLog.scopeSnapshot, {
        ...request(`user:${f.owner}`),
        after,
      });
      if (page.status !== "ok") throw new Error("Expected snapshot");
      for (const { table, rows } of page.pages)
        pages.set(table, [...(pages.get(table) ?? []), ...rows]);
      after = page.next;
    } while (after);
    for (const [table, query, key] of [
      ["tasks", api.taskWebList.webGetByIds, "items"],
      ["docs", api.docs.webGetByIds, "docs"],
      ["plans", api.plans.webGetByIds, "plans"],
      ["projects", api.projects.webGetByIds, "projects"],
      ["conversations", api.inboxShelves.getInboxSessionsByIds, "sessions"],
    ] as const) {
      const expected = pages.get(table)!;
      expect(expected.length).toBeGreaterThan(0);
      const response = await f.as.query(query, {
        ids: expected.map((row) => row._id),
      });
      expect<unknown>(response).toEqual({ status: "ok", [key]: expected });
    }
  });

  test("pending co-owner removal strips conversation cargo and keeps the lifecycle event", async () => {
    const f = await seed();
    const scope = `user:${f.teammate}`;
    const args = { ...request(scope), anchor: 0, from: 0 };
    const ownerId: Id<"session_owners"> = await f.t.run(async (ctx) => {
      await ctx.db.patch(f.conversation, {
        team_id: f.team,
        is_private: false,
        team_visibility: "full",
        updated_at: Date.now(),
      });
      return makeChangeTrackedDb(ctx.db).insert("session_owners", {
        conversation_id: f.conversation,
        user_id: f.teammate,
        added_by: f.owner,
        added_at: Date.now(),
      });
    });
    expect(
      await f.asTeammate.query(api.syncLog.scopeSnapshot, {
        ...request(scope),
        after: null,
      }),
    ).toMatchObject({
      pages: expect.arrayContaining([
        {
          table: "session_owners",
          rows: [expect.objectContaining({ _id: f.conversation })],
        },
      ]),
    });
    await f.t.mutation(internal.titleGeneration.setTitleAndSubtitle, {
      conversation_id: f.conversation,
      title: "Private after removal",
    });
    await f.asTeammate.mutation(api.sessionOwnership.removeSessionOwner, {
      session_id: String(f.conversation),
      owner: "me",
    });
    const slot = await f.t.run(({ db }) =>
      db
        .query("sync_outbox")
        .withIndex("by_scope_entity", (q) =>
          q.eq("scope_key", scope).eq("entity_id", f.conversation),
        )
        .unique(),
    );
    expect(slot).toMatchObject({ pending: true, op: "upsert" });
    expect(slot).not.toHaveProperty("cargo");
    expect(slot).not.toHaveProperty("access");
    const settle = await f.asTeammate.query(api.syncLog.scopeSettle, args);
    expect(settle).toMatchObject({
      status: "ok",
      last: true,
      lifecycle: [
        {
          entity_type: "session_owner",
          entity_id: `session-owner:${f.conversation}`,
          events: ["scope_removed"],
        },
      ],
    });
    expect(await f.t.run(({ db }) => db.get(ownerId))).toBeNull();
    expect(
      await f.asTeammate.query(api.inboxShelves.getInboxSessionsByIds, {
        ids: [String(f.conversation)],
      }),
    ).toEqual({ status: "ok", sessions: [] });
  });

  test("a row larger than the snapshot budget is returned as a partial id and the cursor advances", async () => {
    const f = await seed();
    await f.t.run(({ db }) =>
      db.patch(f.docs[0], { title: "a".repeat(513 * 1024) }),
    );
    const args = request(scopeOf(f));
    let after: unknown = null;
    let found = false;
    do {
      const page = await f.as.query(api.syncLog.scopeSnapshot, {
        ...args,
        after,
      });
      if (page.status !== "ok") throw new Error("Expected snapshot");
      const row = page.pages
        .flatMap((entry) => entry.rows)
        .find((row) => row._id === f.docs[0]);
      if (row) {
        expect(row).toEqual({ _id: f.docs[0], partial: true });
        found = true;
      }
      after = page.next;
    } while (!found && after);
    expect(found).toBe(true);
  });
});

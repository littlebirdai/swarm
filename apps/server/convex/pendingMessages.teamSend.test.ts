import { fencedSeed } from "../test-helpers/fenced-conversation.testkit";
import { internal } from "./_generated/api";
import { requireFixture, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import { describe, expect, test } from "bun:test";
import { evalFilter, filterBuilder } from "./testDb";
import {
  performSessionSend,
  markPendingDelivered,
  applyStuckMessages,
  DEAD_SESSION_REVIVES_PER_PASS,
  enqueuePendingMessage,
  resetConversationPendingMessages,
  retryPendingMessageForUser,
  planStuckMessages,
  planStuckSendNotify,
  stuckSendReach,
  STUCK_SEND_NOTIFY_DEADLINE_MS,
  DEAD_SESSION_REVIVE_WINDOW_MS,
  planDeadSessionRevive,
  sendStatusFor,
} from "./pendingMessages";

// A small fake `ctx.db` that's faithful enough to run the REAL send / poll / claim / heal code
// end-to-end across two users and a team. withIndex ignores the index NAME and matches on the
// index constraints the query builder declares — equivalent to the real index for these queries.
// We deliberately never pass client_id, so enqueue's `.filter()` dedup branch is never taken
// (the fake's query chain doesn't implement .filter).

type Rec = Record<string, any>;

function createDb(seed: Record<string, Rec[]>) {
  const tables: Record<string, Rec[]> = {};
  const counters: Record<string, number> = {};
  for (const [table, rows] of Object.entries(fencedSeed(seed))) {
    tables[table] = rows.map((r) => ({ ...r }));
  }

  const allRows = () => Object.values(tables).flat();

  const db = {
    async get(id: string) {
      return allRows().find((r) => r._id === id) ?? null;
    },
    async insert(table: string, doc: Rec) {
      counters[table] = (counters[table] ?? 0) + 1;
      const _id = `${table}_${counters[table]}`;
      const row = { _id, ...doc };
      (tables[table] ??= []).push(row);
      return _id;
    },
    async patch(id: string, patch: Rec) {
      const row = allRows().find((r) => r._id === id);
      if (!row) throw new Error(`patch: no row ${id}`);
      Object.assign(row, patch);
    },
    query(table: string) {
      const constraints: Array<{
        field: string;
        op: "eq" | "gt" | "lte";
        val: any;
      }> = [];
      const q: any = {
        eq(field: string, val: any) {
          constraints.push({ field, op: "eq", val });
          return q;
        },
        gt(field: string, val: any) {
          constraints.push({ field, op: "gt", val });
          return q;
        },
        lte(field: string, val: any) {
          constraints.push({ field, op: "lte", val });
          return q;
        },
      };
      const filters: Array<(row: Rec) => boolean> = [];
      const run = () =>
        (tables[table] ?? []).filter(
          (r) =>
            constraints.every((c) =>
              c.op === "eq"
                ? String(r[c.field]) === String(c.val)
                : c.op === "gt"
                  ? (r[c.field] ?? -Infinity) > c.val
                  : r[c.field] <= c.val,
            ) && filters.every((f) => f(r)),
        );
      let descending = false;
      const ordered = () => (descending ? [...run()].reverse() : run());
      const chain = {
        withIndex(_name: string, builder: (q: any) => unknown) {
          builder(q);
          return chain;
        },
        filter(builder: (q: any) => any) {
          const expr = builder(filterBuilder);
          filters.push((r) => Boolean(evalFilter(expr, r)));
          return chain;
        },
        order(dir: "asc" | "desc") {
          descending = dir === "desc";
          return chain;
        },
        async collect() {
          return ordered();
        },
        async first() {
          return ordered()[0] ?? null;
        },
        async unique() {
          const rows = ordered();
          if (rows.length > 1)
            throw new Error(`unique() matched ${rows.length} ${table} rows`);
          return rows[0] ?? null;
        },
        async take(n: number) {
          return ordered().slice(0, n);
        },
      };
      return chain;
    },
  };
  return { ctx: { db }, db, tables };
}

function applySweepPage(ctx: { db: unknown }, now: number, ids: string[]) {
  return (applyStuckMessages as any)._handler(ctx, {
    ids,
    now,
    deadRevivesRemaining: DEAD_SESSION_REVIVES_PER_PASS,
    allowHostedWake: true,
  });
}

// Shared world: Alice and Bob are on team T. Bob has a shared session (convBob) and a private one
// (convBobPriv). Alice has her own session (convAlice) that she sends FROM. Carol is a stranger.
function world(
  opts: {
    bobLive?: boolean;
    bobIdle?: boolean;
    bobDaemonOnline?: boolean;
    now: number;
  } = { now: 1_000_000_000_000 },
) {
  const now = opts.now;
  const heartbeat = opts.bobLive === false ? now - 10 * 60_000 : now - 5_000;
  return createDb({
    users: [
      { _id: "uAlice" },
      { _id: "uBob" },
      { _id: "uCarol" },
      { _id: "uBot", name: "Mr Bot", is_bot: true },
      { _id: "uBot2", name: "Other Bot", is_bot: true },
    ],
    teams: [{ _id: "tA" }],
    team_memberships: [
      { _id: "mAlice", user_id: "uAlice", team_id: "tA", visibility: "full" },
      { _id: "mBob", user_id: "uBob", team_id: "tA", visibility: "full" },
      { _id: "mBot", user_id: "uBot", team_id: "tA", visibility: "full" },
      { _id: "mBot2", user_id: "uBot2", team_id: "tA", visibility: "full" },
    ],
    conversations: [
      {
        _id: "convAlice",
        user_id: "uAlice",
        short_id: "jxalice",
        session_id: "sess-alice",
        is_private: true,
        status: "active",
      },
      {
        _id: "convBob",
        user_id: "uBob",
        team_id: "tA",
        short_id: "jxbob01",
        session_id: "sess-bob",
        is_private: false,
        status: "active",
        owner_device_id: "devBob",
      },
      {
        _id: "convBobPriv",
        user_id: "uBob",
        team_id: "tA",
        short_id: "jxbobpv",
        session_id: "sess-bobpv",
        is_private: true,
        status: "active",
      },
      {
        _id: "convCarol",
        user_id: "uCarol",
        short_id: "jxcarol",
        session_id: "sess-carol",
        is_private: true,
        status: "active",
      },
      // Bot-run, no human starter — the only shape a teammate send may auto-claim.
      {
        _id: "convBotRun",
        user_id: "uBot",
        team_id: "tA",
        short_id: "jxbotrn",
        session_id: "sess-botrun",
        is_private: false,
        status: "active",
      },
    ],
    managed_sessions: [
      {
        _id: "msBob",
        user_id: "uBob",
        conversation_id: "convBob",
        session_id: "sess-bob",
        last_heartbeat: heartbeat,
        agent_status: opts.bobIdle === false ? "busy" : "idle",
      },
    ],
    devices:
      opts.bobDaemonOnline === undefined
        ? []
        : [
            {
              _id: "dBob",
              user_id: "uBob",
              device_id: "devBob",
              last_seen: opts.bobDaemonOnline
                ? now - 10_000
                : now - 10 * 60_000,
            },
          ],
    pending_messages: [],
  });
}

describe("direct send — a person typing into a session", () => {
  test("wraps as <user-message from=Name>, never an unknown-session wrapper", async () => {
    const { ctx, tables } = world({ now: Date.now() });
    await ctx.db.patch("uAlice", { name: "Alice" });
    const res = await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      body: "its me - you can proceed",
      direct: true,
    });

    expect(res.cross_user).toBe(true);
    const row = tables.pending_messages[0];
    expect(row.from_user_id).toBe("uAlice");
    expect(row.owner_user_id).toBe("uBob");
    expect(row.content).toBe(
      '<user-message from="Alice">\nits me - you can proceed\n</user-message>',
    );
    expect(row.content).not.toContain("<session-message");
    expect(row.content).not.toContain("unknown");
  });

  test("a direct send into your own session still names you", async () => {
    const { ctx, tables } = world({ now: Date.now() });
    await ctx.db.patch("uAlice", { name: "Alice" });
    await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxalice",
      body: "hi",
      direct: true,
    });
    expect(tables.pending_messages[0].content).toBe(
      '<user-message from="Alice">\nhi\n</user-message>',
    );
  });
});

describe("send with a sender that resolves to nothing", () => {
  test("is rejected before enqueue — never delivered as from=unknown", async () => {
    const { ctx, tables } = world({ now: Date.now() });
    await expect(
      performSessionSend(ctx as any, "uAlice" as any, {
        client_id: crypto.randomUUID(),
        to: "jxbob01",
        from: "0199c3ab-1234-4d8f-9c1e-not-a-session",
        body: "ship it",
      }),
    ).rejects.toThrow(/not found/);
    expect(tables.pending_messages.length).toBe(0);
  });

  test("an explicit jx short id still attributes without a row, and no sender still delivers", async () => {
    const { ctx, tables } = world({ now: Date.now() });
    await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      from: "jxghost",
      body: "a",
    });
    await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      body: "b",
    });
    expect(tables.pending_messages[0].content).toContain(
      '<session-message from="jxghost"',
    );
    expect(tables.pending_messages[1].content).toContain(
      '<session-message from="unknown"',
    );
  });
});

// jx74yqy (moved under Cam's account) could not answer jx75sbx, the private session that
// had just written to it. A session may always answer the one that wrote to it, only that one.
describe("reply to the session that wrote to you", () => {
  test("Bob answers Alice's private session from the session she wrote to", async () => {
    const { ctx, tables } = world({ now: Date.now() });
    await expect(
      performSessionSend(ctx as any, "uBob" as any, {
        client_id: crypto.randomUUID(),
        to: "jxalice",
        from: "jxbob01",
        body: "before",
      }),
    ).rejects.toThrow(/No session found/);
    await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      from: "jxalice",
      body: "please take this",
    });
    await performSessionSend(ctx as any, "uBob" as any, {
      client_id: crypto.randomUUID(),
      to: "jxalice",
      from: "jxbob01",
      body: "done",
    });
    const reply = tables.pending_messages.at(-1)!;
    expect(reply.conversation_id).toBe("convAlice");
    expect(reply.from_conversation_id).toBe("convBob");
    expect(reply.content).toContain('<session-message from="jxbob01"');
  });

  test("another session of the same person, or a stranger, still may not", async () => {
    const { ctx } = world({ now: Date.now() });
    await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      from: "jxalice",
      body: "please take this",
    });
    await expect(
      performSessionSend(ctx as any, "uBob" as any, {
        client_id: crypto.randomUUID(),
        to: "jxalice",
        from: "jxbobpv",
        body: "x",
      }),
    ).rejects.toThrow(/No session found/);
    await expect(
      performSessionSend(ctx as any, "uCarol" as any, {
        client_id: crypto.randomUUID(),
        to: "jxalice",
        from: "jxcarol",
        body: "x",
      }),
    ).rejects.toThrow(/No session found/);
  });

  // F29: the reply channel lasts only while the two still share a team.
  test("a member removed since may no longer answer", async () => {
    const { ctx, tables } = world({ now: Date.now() });
    await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      from: "jxalice",
      body: "please take this",
    });
    tables.team_memberships = tables.team_memberships.filter(
      (m: any) => m.user_id !== "uBob",
    );
    await expect(
      performSessionSend(ctx as any, "uBob" as any, {
        client_id: crypto.randomUUID(),
        to: "jxalice",
        from: "jxbob01",
        body: "still here",
      }),
    ).rejects.toThrow(/No session found/);
  });

  test("a sender cannot borrow a session it does not run", async () => {
    const { ctx } = world({ now: Date.now() });
    await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      from: "jxalice",
      body: "please take this",
    });
    await expect(
      performSessionSend(ctx as any, "uCarol" as any, {
        client_id: crypto.randomUUID(),
        to: "jxalice",
        from: "jxbob01",
        body: "x",
      }),
    ).rejects.toThrow();
  });
});

// A short id is 7 characters and collides often. Resolving to the newest match
// sent 117 workers' reports meant for the Marketplaces lead (a weeks-old
// standing session) to a newer reviewer sharing its prefix (week of 2026-11-17).
describe("a short id shared by several sessions", () => {
  async function twins() {
    const w = world({ now: Date.now() });
    w.tables.conversations.push(
      {
        _id: "convLead",
        user_id: "uAlice",
        short_id: "jxtwin0",
        session_id: "sess-lead",
        is_private: true,
        status: "active",
      },
      {
        _id: "convWorker",
        user_id: "uAlice",
        short_id: "jxworkr",
        session_id: "sess-worker",
        is_private: true,
        status: "active",
        spawned_by_conversation_id: "convLead",
      },
      {
        _id: "convPen",
        user_id: "uAlice",
        short_id: "jxpenpl",
        session_id: "sess-pen",
        is_private: true,
        status: "active",
      },
      {
        _id: "convTwin",
        user_id: "uAlice",
        short_id: "jxtwin0",
        session_id: "sess-twin",
        is_private: true,
        status: "active",
      },
    );
    fencedSeed({
      conversations: w.tables.conversations.slice(-4),
      conversation_execution_heads: w.tables.conversation_execution_heads,
      execution_bindings: w.tables.execution_bindings,
    });
    return w;
  }

  test("a worker's report reaches its own lead, not a newer session with the same short id", async () => {
    const { ctx, tables } = await twins();
    await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxtwin0",
      from: "jxworkr",
      body: "done",
    });
    expect(tables.pending_messages[0].conversation_id).toBe("convLead");
  });

  test("a lead reaches its own worker over a newer twin", async () => {
    const { ctx, tables } = await twins();
    tables.conversations.push({
      _id: "convWorker2",
      user_id: "uAlice",
      short_id: "jxworkr",
      session_id: "sess-w2",
      is_private: true,
      status: "active",
    });
    fencedSeed({
      conversations: tables.conversations.slice(-1),
      conversation_execution_heads: tables.conversation_execution_heads,
      execution_bindings: tables.execution_bindings,
    });
    await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxworkr",
      from: "jxtwin0",
      body: "next",
    });
    // jxtwin0 as a sender is itself ambiguous among Alice's own sessions; the newest (convTwin) sends,
    // so pin the sender by its longer prefix to speak as the lead.
    tables.pending_messages.length = 0;
    await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxworkr",
      from: "convLead",
      body: "next",
    });
    expect(tables.pending_messages[0].conversation_id).toBe("convWorker");
  });

  test("a reply reaches the session that wrote to the sender", async () => {
    const { ctx, tables } = await twins();
    tables.pending_messages.push({
      _id: "pm0",
      conversation_id: "convPen",
      from_conversation_id: "convLead",
      content: '<session-message from="jxtwin0">hi</session-message>',
      status: "delivered",
      created_at: 1,
    });
    await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxtwin0",
      from: "jxpenpl",
      body: "answer",
    });
    expect(tables.pending_messages.at(-1)!.conversation_id).toBe("convLead");
  });

  test("with no relation to the sender the newest match still wins", async () => {
    const { ctx, tables } = await twins();
    await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxtwin0",
      from: "jxpenpl",
      body: "hello",
    });
    await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxtwin0",
      body: "hello",
    });
    expect(tables.pending_messages.map((r) => r.conversation_id)).toEqual([
      "convTwin",
      "convTwin",
    ]);
  });

  test("cast send --status reads the same session a send reaches", async () => {
    const { ctx } = await twins();
    await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxtwin0",
      from: "jxworkr",
      body: "done",
    });
    const status = await sendStatusFor(ctx as any, "uAlice" as any, {
      to: "jxtwin0",
      from: "jxworkr",
    });
    expect(status.sends.length).toBe(1);
  });
});

describe("team send — authorization", () => {
  test("Alice can send to Bob's team-shared session; row is owned by Bob, attributed to Alice", async () => {
    const { ctx, db, tables } = world({ now: Date.now() });
    const res = await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      from: "jxalice",
      body: "can you take the auth half?",
    });

    expect(res.cross_user).toBe(true);
    expect(res.to_short_id).toBe("jxbob01");
    expect(res.from_short_id).toBe("jxalice");
    expect(res.target_live).toBe(true);

    const row = tables.pending_messages[0];
    expect(row.from_user_id).toBe("uAlice");
    expect(row.owner_user_id).toBe("uBob"); // delivery routes to Bob's daemon
    expect(row.from_conversation_id).toBe("convAlice"); // failure feedback channel set
    expect(row.content).toContain('<session-message from="jxalice">');
    expect(row.content).toContain("can you take the auth half?");
  });

  test("preserves an exact multi-line body instead of trimming code or blank lines", async () => {
    const { ctx, tables } = world({ now: Date.now() });
    const body = "    const answer = 42;\n\n";
    await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      from: "jxalice",
      body,
    });

    expect(tables.pending_messages[0].content).toBe(
      `<session-message from="jxalice">\n${body}\n</session-message>`,
    );
  });

  test("raw slash commands stay unwrapped; a report body is refused", async () => {
    const { ctx, tables } = world({ now: Date.now() });
    await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxalice",
      body: "/model opus",
      raw: true,
    });
    expect(tables.pending_messages[0].content).toBe("/model opus");
    await expect(
      performSessionSend(ctx as any, "uAlice" as any, {
        client_id: crypto.randomUUID(),
        to: "jxalice",
        from: "jxalice",
        body: "Backend B (ct-51438) review fixes: all five of mine fixed.",
        raw: true,
      }),
    ).rejects.toThrow(/only for slash commands/);
  });

  test("rejects a whitespace-only body without normalizing valid bodies", async () => {
    const { ctx } = world({ now: Date.now() });
    await expect(
      performSessionSend(ctx as any, "uAlice" as any, {
        client_id: crypto.randomUUID(),
        to: "jxbob01",
        from: "jxalice",
        body: " \n\t ",
      }),
    ).rejects.toThrow("Message body is empty");
  });

  test("Alice CANNOT send to Bob's PRIVATE session (not team-visible)", async () => {
    const { ctx } = world({ now: 1_000_000_000_000 });
    await expect(
      performSessionSend(ctx as any, "uAlice" as any, {
        client_id: crypto.randomUUID(),
        to: "jxbobpv",
        from: "jxalice",
        body: "hi",
      }),
    ).rejects.toThrow(/No session found/);
  });

  test("Alice CANNOT send to a stranger's session (no shared team)", async () => {
    const { ctx } = world({ now: 1_000_000_000_000 });
    await expect(
      performSessionSend(ctx as any, "uAlice" as any, {
        client_id: crypto.randomUUID(),
        to: "jxcarol",
        from: "jxalice",
        body: "hi",
      }),
    ).rejects.toThrow(/No session found/);
  });

  test("send to an OFFLINE teammate session still queues, but reports target_live=false (CLI warns)", async () => {
    const { ctx, tables } = world({ bobLive: false, now: Date.now() });
    const res = await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      from: "jxalice",
      body: "you there?",
    });
    expect(res.target_live).toBe(false); // CLI prints the "no live daemon" hint off this
    expect(tables.pending_messages[0].status).toBe("pending"); // never rejected — it's queued
  });

  test("an idle session whose owning daemon is online reports target_live=true (no false offline warning)", async () => {
    const { ctx } = world({
      bobLive: false,
      bobDaemonOnline: true,
      now: Date.now(),
    });
    const res = await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      from: "jxalice",
      body: "still there?",
    });
    expect(res.target_live).toBe(true);
  });

  test("a quiet session on an offline daemon still reports target_live=false", async () => {
    const { ctx } = world({
      bobLive: false,
      bobDaemonOnline: false,
      now: Date.now(),
    });
    const res = await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      from: "jxalice",
      body: "still there?",
    });
    expect(res.target_live).toBe(false);
  });

  test("a cross-user send into a human-run session does not claim it — the starter stays responsible", async () => {
    const { ctx, tables } = world({ now: Date.now() });
    const res = await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      from: "jxalice",
      body: "picking this up",
    });
    expect(res.auto_owned).toBe(false);
    const conv = tables.conversations.find((c) => c._id === "convBob")!;
    expect(conv.owner_user_id).toBeUndefined();
    expect(tables.session_owners ?? []).toEqual([]);
    expect(tables.pending_messages[0].owner_user_id).toBe("uBob");
  });

  test("a cross-user send into a BOT-run unowned session auto-owns it onto the sender", async () => {
    const { ctx, tables } = world({ now: Date.now() });
    const res = await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbotrn",
      from: "jxalice",
      body: "picking this up",
    });
    expect(res.auto_owned).toBe(true);
    const conv = tables.conversations.find((c) => c._id === "convBotRun")!;
    expect(conv.owner_user_id).toBe("uAlice");
    expect(tables.pending_messages[0].owner_user_id).toBe("uBot");
  });

  test("a bot-run session a human originally started is not auto-claimed", async () => {
    const { ctx, tables } = world({ now: Date.now() });
    tables.conversations.find((c) => c._id === "convBotRun")!.author_user_id =
      "uBob";
    const res = await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbotrn",
      from: "jxalice",
      body: "fyi",
    });
    expect(res.auto_owned).toBe(false);
    expect(
      tables.conversations.find((c) => c._id === "convBotRun")!.owner_user_id,
    ).toBeUndefined();
  });

  test("a BOT sender never auto-owns — a bot-run thread stays claimable by the first human", async () => {
    const { ctx, tables } = world({ now: Date.now() });
    const botRes = await performSessionSend(ctx as any, "uBot2" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbotrn",
      body: "status ping",
    });
    expect(botRes.auto_owned).toBe(false);
    expect(
      tables.conversations.find((c) => c._id === "convBotRun")!.owner_user_id,
    ).toBeUndefined();
    expect(tables.pending_messages[0].content).toContain("status ping");
    const humanRes = await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbotrn",
      from: "jxalice",
      body: "on it",
    });
    expect(humanRes.auto_owned).toBe(true);
    expect(
      tables.conversations.find((c) => c._id === "convBotRun")!.owner_user_id,
    ).toBe("uAlice");
  });

  test("a cross-user send NEVER steals an existing owner", async () => {
    const { ctx, tables } = world({ now: Date.now() });
    tables.conversations.find((c) => c._id === "convBob")!.owner_user_id =
      "uCarol";
    const res = await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      from: "jxalice",
      body: "fyi",
    });
    expect(res.auto_owned).toBe(false);
    expect(
      tables.conversations.find((c) => c._id === "convBob")!.owner_user_id,
    ).toBe("uCarol");
  });

  // session_owners is the canonical owner store; owner_user_id is only a cache
  // of the primary. An owner recorded ONLY in the table (no cache yet) must still
  // block a steal — otherwise a secondary owner could be silently displaced.
  test("the owner SET is authoritative — a join-table owner with no cached primary blocks auto-claim", async () => {
    const { ctx, tables } = world({ now: Date.now() });
    tables.session_owners = [
      {
        _id: "so1",
        conversation_id: "convBob",
        user_id: "uCarol",
        added_by: "uCarol",
        added_at: 1,
      },
    ];
    const res = await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      from: "jxalice",
      body: "fyi",
    });
    expect(res.auto_owned).toBe(false);
    expect(tables.session_owners.map((r: any) => r.user_id)).toEqual([
      "uCarol",
    ]);
  });

  // The reverse guard: a legacy row with a cached owner but no join row (written
  // before the session_owners backfill) must not be auto-claimed either.
  test("auto-claim writes the canonical join row, not just the owner_user_id cache", async () => {
    const { ctx, tables } = world({ now: Date.now() });
    const res = await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbotrn",
      from: "jxalice",
      body: "on it",
    });
    expect(res.auto_owned).toBe(true);
    expect((tables.session_owners ?? []).map((r: any) => r.user_id)).toEqual([
      "uAlice",
    ]);
    expect(
      tables.conversations.find((c) => c._id === "convBotRun")!.owner_user_id,
    ).toBe("uAlice");
  });

  test("a self-send (Bob → his own session) records its sender and keeps owner == sender", async () => {
    const { ctx, db, tables } = world({ now: 1_000_000_000_000 });
    const res = await performSessionSend(ctx as any, "uBob" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      from: "jxbob01",
      body: "note to self",
    });
    expect(res.cross_user).toBe(false);
    expect(res.auto_owned).toBe(false); // self-sends never assign second-party ownership
    expect(
      tables.conversations.find((c) => c._id === "convBob")!.owner_user_id,
    ).toBeUndefined();
    const row = tables.pending_messages[0];
    expect(row.owner_user_id).toBe("uBob");
    expect(row.from_user_id).toBe("uBob");
    expect(row.from_conversation_id).toBe("convBob"); // the channel that reports a stuck wait back
  });
});

describe("a session's own agents: a wait is never reported", () => {
  // An orchestrator's workers reported into it and sat undelivered for an hour
  // while the senders read "sent" (jx77xjt, 2026-10-16).
  test("idle live target past the deadline: nothing is said, message KEPT", async () => {
    const now = 1_000_000_000_000;
    const { ctx, tables } = world({ bobLive: true, bobIdle: true, now });
    await performSessionSend(ctx as any, "uBob" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      from: "jxbobpv",
      body: "plan is ready",
    });
    const msg = tables.pending_messages[0];
    msg.created_at = now - (STUCK_SEND_NOTIFY_DEADLINE_MS + 60_000);

    expect(
      (
        await applySweepPage(
          ctx,
          now,
          tables.pending_messages.map((row) => row._id),
        )
      ).notified,
    ).toBe(0);
    expect(msg.status).not.toBe("cancelled");
    expect(
      tables.pending_messages.filter(
        (m) => m.conversation_id === "convBobPriv",
      ),
    ).toHaveLength(0);
  });

  test("busy target: nothing is said", async () => {
    const now = 1_000_000_000_000;
    const { ctx, tables } = world({ bobLive: true, bobIdle: false, now });
    await performSessionSend(ctx as any, "uBob" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      from: "jxbobpv",
      body: "plan is ready",
    });
    tables.pending_messages[0].created_at =
      now - (STUCK_SEND_NOTIFY_DEADLINE_MS + 60_000);

    expect(
      (
        await applySweepPage(
          ctx,
          now,
          tables.pending_messages.map((row) => row._id),
        )
      ).notified,
    ).toBe(0);
    expect(
      tables.pending_messages.filter(
        (m) => m.conversation_id === "convBobPriv",
      ),
    ).toHaveLength(0);
  });
});

describe("stuckSendReach", () => {
  const held = {
    delivery_disposition_reason:
      "runs in Ghostty, which Codecast can't type into",
  };
  test("a terminal hold is named even when no managed row says the session is live", () => {
    expect(
      stuckSendReach(held, { gone: false, live: false, ready: false }),
    ).toBe("terminal");
  });
  test("a terminal hold outranks the live guesses", () => {
    expect(stuckSendReach(held, { gone: false, live: true, ready: true })).toBe(
      "terminal",
    );
  });
  test("a terminal hold that names its fix is still a terminal hold", () => {
    const withHint = {
      delivery_disposition_reason: `${held.delivery_disposition_reason}: macOS does not let Codecast control Ghostty on that Mac`,
    };
    expect(
      stuckSendReach(withHint, { gone: false, live: false, ready: false }),
    ).toBe("terminal");
  });
  test("a target that no longer exists still reads as gone", () => {
    expect(
      stuckSendReach(held, { gone: true, live: false, ready: false }),
    ).toBe("gone");
  });
  test("without a hold, liveness decides as before", () => {
    expect(stuckSendReach({}, { gone: false, live: false, ready: false })).toBe(
      "offline",
    );
    expect(stuckSendReach({}, { gone: false, live: true, ready: false })).toBe(
      "busy",
    );
    expect(stuckSendReach({}, { gone: false, live: true, ready: true })).toBe(
      "stuck",
    );
    expect(
      stuckSendReach(
        { delivery_disposition_reason: "waiting for a human answer" },
        { gone: false, live: false, ready: false },
      ),
    ).toBe("offline");
  });
});

describe("planStuckSendNotify — pure decision", () => {
  const now = 5_000_000;
  const base = {
    status: "pending",
    created_at: now - (STUCK_SEND_NOTIFY_DEADLINE_MS + 1),
    from_conversation_id: "convAlice" as any,
    from_user_id: "uAlice" as any,
    owner_user_id: "uBob" as any,
  };

  test("a send still on its way (busy, offline, or idle and retried) → skip: nothing for the sender to do", () => {
    for (const reach of ["busy", "offline", "stuck"] as const) {
      expect(planStuckSendNotify(base, reach, now).kind).toBe("skip");
      expect(
        planStuckSendNotify(
          { ...base, owner_user_id: "uAlice" as any },
          reach,
          now,
        ).kind,
      ).toBe("skip");
    }
  });
  test("target gone or held in a terminal → notify", () => {
    expect(planStuckSendNotify(base, "gone", now)).toEqual({
      kind: "notify",
      reach: "gone",
    });
    expect(planStuckSendNotify(base, "terminal", now)).toEqual({
      kind: "notify",
      reach: "terminal",
    });
  });
  test("typed in and awaiting its echo → skip: the unconfirmed path tells the sender", () => {
    expect(
      planStuckSendNotify({ ...base, status: "injected" }, "gone", now).kind,
    ).toBe("skip");
    expect(
      planStuckSendNotify(
        { ...base, status: "injected", owner_user_id: "uAlice" as any },
        "gone",
        now,
      ).kind,
    ).toBe("skip");
  });
  test("no sender conversation → skip", () => {
    expect(
      planStuckSendNotify(
        { ...base, from_conversation_id: undefined },
        "gone",
        now,
      ).kind,
    ).toBe("skip");
  });
  test("already notified → skip", () => {
    expect(
      planStuckSendNotify(
        { ...base, sender_notified_at: now - 1 } as any,
        "gone",
        now,
      ).kind,
    ).toBe("skip");
  });
  test("before deadline → skip", () => {
    expect(
      planStuckSendNotify({ ...base, created_at: now - 1_000 }, "gone", now)
        .kind,
    ).toBe("skip");
  });
  test("terminal (delivered) → skip", () => {
    expect(
      planStuckSendNotify({ ...base, status: "delivered" }, "gone", now).kind,
    ).toBe("skip");
  });
  test("legacy row without owner_user_id → skip", () => {
    expect(
      planStuckSendNotify({ ...base, owner_user_id: undefined }, "gone", now)
        .kind,
    ).toBe("skip");
  });
});

describe("idle and killed targets", () => {
  const HOUR = 60 * 60 * 1000;
  function staleWorld(
    bob: Record<string, unknown>,
    alice: Record<string, unknown> = {},
  ) {
    const w = world({ now: Date.now() });
    Object.assign(
      w.tables.conversations.find((c) => c._id === "convBob")!,
      bob,
    );
    Object.assign(
      w.tables.conversations.find((c) => c._id === "convAlice")!,
      alice,
    );
    return w;
  }
  const idle = {
    usage_totals: {
      input: 1,
      output: 1,
      cache_read: 1,
      cache_write: 1,
      updated_at: Date.now() - 3 * HOUR,
      context_tokens: 480_000,
    },
  };
  const fresh = {
    usage_totals: {
      input: 1,
      output: 1,
      cache_read: 1,
      cache_write: 1,
      updated_at: Date.now() - 5 * 60_000,
      context_tokens: 480_000,
    },
  };

  test("delivers into a session idle past the cache lifetime: idling never holds a send", async () => {
    const { ctx, tables } = staleWorld(idle);
    await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      from: "jxalice",
      body: "any update?",
      wake: false,
    });
    expect(tables.pending_messages).toHaveLength(1);
  });

  test("holds a send into a killed session, naming the cost, and queues nothing", async () => {
    const { ctx, tables } = staleWorld({
      ...idle,
      inbox_killed_at: Date.now() - HOUR,
    });
    await expect(
      performSessionSend(ctx as any, "uAlice" as any, {
        client_id: crypto.randomUUID(),
        to: "jxbob01",
        from: "jxalice",
        body: "any update?",
        wake: false,
      }),
    ).rejects.toThrow(
      /Not sent\. jxbob01 was killed.*480k tokens.*--wake.*cast read jxbob01/,
    );
    expect(tables.pending_messages).toHaveLength(0);
  });

  test("delivers into a session that ran recently", async () => {
    const { ctx, tables } = staleWorld(fresh);
    await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      from: "jxalice",
      body: "hi",
      wake: false,
    });
    expect(tables.pending_messages).toHaveLength(1);
  });

  test("holds a send into a killed session even when it ran recently", async () => {
    const { ctx, tables } = staleWorld({
      ...fresh,
      inbox_killed_at: Date.now() - 60_000,
    });
    await expect(
      performSessionSend(ctx as any, "uAlice" as any, {
        client_id: crypto.randomUUID(),
        to: "jxbob01",
        from: "jxalice",
        body: "hi",
        wake: false,
      }),
    ).rejects.toThrow(/jxbob01 was killed/);
    expect(tables.pending_messages).toHaveLength(0);
  });

  test("--wake, a worker reporting back, a dormant session, and a caller that never asked all deliver", async () => {
    const woken = staleWorld(idle);
    await performSessionSend(woken.ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      from: "jxalice",
      body: "go",
      wake: true,
    });
    expect(woken.tables.pending_messages).toHaveLength(1);

    const reporting = staleWorld(idle, {
      spawned_by_conversation_id: "convBob",
    });
    await performSessionSend(reporting.ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      from: "jxalice",
      body: "done: abc123",
      wake: false,
    });
    expect(reporting.tables.pending_messages).toHaveLength(1);

    const dormant = staleWorld({ ...idle, thread_state_status: "dormant" });
    await performSessionSend(dormant.ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      from: "jxalice",
      body: "your review is ready",
      wake: false,
    });
    expect(dormant.tables.pending_messages).toHaveLength(1);

    const legacy = staleWorld(idle);
    await performSessionSend(legacy.ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      from: "jxalice",
      body: "old cli",
    });
    expect(legacy.tables.pending_messages).toHaveLength(1);
  });

  test("a role's seat and a lead's own worker deliver however long they idled", async () => {
    const seat = staleWorld({ ...idle, standing_role_id: "role1" });
    await performSessionSend(seat.ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      from: "jxalice",
      body: "the review command works again",
      wake: false,
    });
    expect(seat.tables.pending_messages).toHaveLength(1);

    const worker = staleWorld({
      ...idle,
      spawned_by_conversation_id: "convAlice",
    });
    await performSessionSend(worker.ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      from: "jxalice",
      body: "one more fix",
      wake: false,
    });
    expect(worker.tables.pending_messages).toHaveLength(1);
  });

  test("a killed session stays held even for the worker it started", async () => {
    const { ctx, tables } = staleWorld(
      { ...idle, inbox_killed_at: Date.now() - HOUR },
      { spawned_by_conversation_id: "convBob" },
    );
    await expect(
      performSessionSend(ctx as any, "uAlice" as any, {
        client_id: crypto.randomUUID(),
        to: "jxbob01",
        from: "jxalice",
        body: "done",
        wake: false,
      }),
    ).rejects.toThrow(/was killed/);
    expect(tables.pending_messages).toHaveLength(0);
  });

  test("a follow-up to the sender's own killed worker restarts it", async () => {
    const { ctx, tables } = staleWorld({
      ...idle,
      inbox_killed_at: Date.now() - HOUR,
      spawned_by_conversation_id: "convAlice",
    });
    await performSessionSend(ctx as any, "uAlice" as any, {
      client_id: crypto.randomUUID(),
      to: "jxbob01",
      from: "jxalice",
      body: "one more fix",
      wake: false,
    });
    expect(tables.pending_messages).toHaveLength(1);
  });
});

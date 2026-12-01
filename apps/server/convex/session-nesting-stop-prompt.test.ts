import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { killConversation } from "./lib/sessionRestartHelpers";
import { sendEscapeToSession } from "./sessionRestart";
import { closeSetsAsideOnServer } from "./lib/closeAside";
import {
  buildAskingParents,
  groupPoolChildren,
  hydratePoolIntermediateParents,
} from "./lib/inboxLivenessPlacement";

const OWNER = "stop-owner" as any;

function makeConv(id: string, extra: Record<string, unknown> = {}) {
  return {
    _id: id,
    user_id: OWNER,
    session_id: `sid-${id}`,
    short_id: id.slice(0, 7),
    owner_device_id: "mac-1",
    agent_type: "claude_code",
    status: "active",
    is_private: true,
    message_count: 2,
    started_at: 1,
    updated_at: 1,
    title: `Title ${id}`,
    ...extra,
  };
}

function makeCtx(db: any) {
  return {
    db,
    auth: { getUserIdentity: async () => ({ subject: `${OWNER}|session` }) },
    scheduler: { runAfter: async () => null },
  };
}

describe("subtree stop", () => {
  test("killConversation stops children and grandchildren", async () => {
    const db = makeFakeDb({
      users: [{ _id: OWNER }],
      conversations: [
        makeConv("parent"),
        makeConv("child", {
          parent_conversation_id: "parent",
          is_subagent: true,
        }),
        makeConv("grandchild", {
          parent_conversation_id: "child",
          is_subagent: true,
        }),
      ],
      daemon_commands: [],
      pending_messages: [],
      agent_tasks: [],
    });
    const ctx = makeCtx(db);

    await killConversation(ctx, OWNER, {
      conversation_id: "parent" as any,
      mark_completed: true,
    });

    const parent = await db.get("parent");
    const child = await db.get("child");
    const grandchild = await db.get("grandchild");
    expect(parent.status).toBe("completed");
    expect(child.status).toBe("completed");
    expect(grandchild.status).toBe("completed");

    const killedIds = db._inserted
      .filter(
        (r: any) =>
          r.table === "daemon_commands" && r.doc.command === "kill_session",
      )
      .map((r: any) => JSON.parse(r.doc.args).conversation_id);
    expect(killedIds).toContain("parent");
    expect(killedIds).toContain("child");
    expect(killedIds).toContain("grandchild");
  });

  test("sendEscapeToSession interrupts only the target turn and does not interrupt children", async () => {
    const db = makeFakeDb({
      users: [{ _id: OWNER }],
      conversations: [
        makeConv("parent"),
        makeConv("child", {
          parent_conversation_id: "parent",
          is_subagent: true,
        }),
        makeConv("grandchild", {
          parent_conversation_id: "child",
          is_subagent: true,
        }),
      ],
      daemon_commands: [],
    });
    const ctx = makeCtx(db);

    await (sendEscapeToSession as any)._handler(ctx, {
      conversation_id: "parent",
      pressed_at: Date.now(),
    });

    const escapedIds = db._inserted
      .filter(
        (r: any) => r.table === "daemon_commands" && r.doc.command === "escape",
      )
      .map((r: any) => JSON.parse(r.doc.args).conversation_id);
    expect(escapedIds).toEqual(["parent"]);
  });

  test("closeSetsAsideOnServer sets aside when a grandchild is mid-turn", async () => {
    const now = Date.now();
    const db = makeFakeDb({
      users: [{ _id: OWNER }],
      conversations: [
        makeConv("parent", { updated_at: now - 10 * 60_000 }),
        makeConv("child", {
          parent_conversation_id: "parent",
          is_subagent: true,
          updated_at: now - 10 * 60_000,
        }),
        makeConv("grandchild", {
          parent_conversation_id: "child",
          is_subagent: true,
          has_pending_messages: true,
          nesting_live_root_id: "parent",
          updated_at: now,
        }),
      ],
      managed_sessions: [],
      pending_messages: [],
      agent_tasks: [],
    });
    const parent = await db.get("parent");
    expect(await closeSetsAsideOnServer({ db }, parent, now)).toBe("nested");
  });
});

describe("child prompt rollup on parent row", () => {
  test("grandchild permission prompt rolls up to root parent with child prompt summary", async () => {
    const now = Date.now();
    const parent = makeConv("parent", { updated_at: now });
    const child = makeConv("child", {
      parent_conversation_id: "parent",
      is_subagent: true,
      updated_at: now,
    });
    const grandchild = makeConv("grandchild", {
      parent_conversation_id: "child",
      is_subagent: true,
      title: "Fix migration",
      updated_at: now,
    });
    const db = makeFakeDb({
      conversations: [parent, child, grandchild],
      messages: [],
    });
    const grouped = groupPoolChildren([parent, child, grandchild]);
    expect((grouped.get("parent") ?? []).map((c: any) => c._id)).toContain(
      "grandchild",
    );

    const maps = {
      liveConvIds: new Set(["parent", "child", "grandchild"]),
      agentStatusMap: new Map([["grandchild", "permission_blocked"]]),
      openTasksMap: new Map(),
      lastHeartbeatMap: new Map([["grandchild", now]]),
    };
    const res = await buildAskingParents({ db }, grouped, maps as any, now);
    expect(res.asking.has("parent")).toBe(true);
    expect(res.childPromptFor("parent")).toEqual({
      conversation_id: "grandchild",
      title: "Fix migration",
      kind: "permission",
    });
  });

  test("grandchild prompt reaches root parent when middle child is outside the pool window", async () => {
    const now = Date.now();
    const parent = makeConv("parent", { updated_at: now });
    const child = makeConv("child", {
      parent_conversation_id: "parent",
      is_subagent: true,
      updated_at: now - 10_000,
    });
    const grandchild = makeConv("grandchild", {
      parent_conversation_id: "child",
      is_subagent: true,
      title: "Deep check",
      updated_at: now,
    });
    const db = makeFakeDb({
      conversations: [parent, child, grandchild],
      messages: [],
    });
    const poolWithoutMiddle = [parent, grandchild];
    const lookup = await hydratePoolIntermediateParents(
      { db },
      poolWithoutMiddle,
    );
    const grouped = groupPoolChildren(poolWithoutMiddle, lookup);
    expect((grouped.get("parent") ?? []).map((c: any) => c._id)).toContain(
      "grandchild",
    );
  });
});

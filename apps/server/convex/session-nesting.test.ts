import { fencedSeed } from "../test-helpers/fenced-conversation.testkit";
import { afterEach, describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { createSessionFromCli } from "./spawn";
import {
  adminLinkChildrenBySessionId,
  linkSessions,
  reportNestingRefusal,
  setParentConversation,
} from "./sessionHierarchy";
import {
  SESSION_NESTING_DEPTH_LIMIT,
  SESSION_NESTING_MACHINE_LIMIT,
  SESSION_NESTING_TREE_LIMIT,
  machineLiveLimitFromMemory,
} from "./lib/session-nesting.rules";

const OWNER = "nesting-owner";
const GIB = 1024 * 1024 * 1024;

function makeConv(
  id: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    _id: id,
    user_id: OWNER,
    session_id: `sid-${id}`,
    short_id: id.slice(0, 7),
    git_root: "/repo",
    project_path: "/repo",
    owner_device_id: "mac-1",
    status: "active",
    is_private: true,
    message_count: 1,
    started_at: 1,
    updated_at: 1,
    ...extra,
  };
}

function makeWorld(
  conversations: Record<string, unknown>[],
  machineResources: Record<string, unknown>[] = [],
) {
  const byId = new Map(conversations.map((row) => [row._id, row]));
  const indexed = conversations.map((row) => {
    let root = row;
    for (
      let hop = 0;
      hop < 2 && root.parent_conversation_id && !root.parent_message_uuid;
      hop++
    ) {
      root = byId.get(root.parent_conversation_id) ?? root;
    }
    return {
      ...row,
      live_device_id:
        row.status !== "completed" ? row.owner_device_id : undefined,
      nesting_live_root_id:
        row.status !== "completed" && root !== row ? root._id : undefined,
    };
  });
  const db = makeFakeDb(
    fencedSeed({
      users: [{ _id: OWNER }],
      conversations: indexed,
      devices: [
        {
          _id: "device-row",
          user_id: OWNER,
          device_id: "mac-1",
          last_seen: Date.now(),
        },
      ],
      machine_resources: machineResources,
    }),
  );
  const ctx = {
    db,
    scheduler: { runAfter: async () => null },
    auth: { getUserIdentity: async () => ({ subject: `${OWNER}|session` }) },
  };
  const spawnUnder = (
    parentSessionId: string,
    prompt: string,
    extra: Record<string, unknown> = {},
  ) =>
    (createSessionFromCli as any)._handler(ctx, {
      prompt,
      agent_type: "claude_code",
      project_path: "/repo",
      git_root: "/repo",
      parent_session: parentSessionId,
      spawner_session: parentSessionId,
      spawn_device_id: "mac-1",
      ...extra,
    });
  return { db, ctx, spawnUnder };
}

const savedEnv: Record<string, string | undefined> = {};
function setEnv(key: string, value: string | undefined) {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const key of Object.keys(savedEnv)) delete savedEnv[key];
});

describe("session nesting depth limit", () => {
  test("allows parent -> child -> grandchild and refuses a fourth level", async () => {
    setEnv("SESSION_MACHINE_LIVE_LIMIT", "8");
    const w = makeWorld([makeConv("root")]);
    const child = await w.spawnUnder("sid-root", "work on child");
    const childDoc = await w.db.get(child.conversation_id);
    expect(childDoc.parent_conversation_id).toBe("root");

    const grandchild = await w.spawnUnder(
      childDoc.session_id,
      "work on grandchild",
    );
    const grandchildDoc = await w.db.get(grandchild.conversation_id);
    expect(grandchildDoc.parent_conversation_id).toBe(child.conversation_id);

    await expect(
      w.spawnUnder(grandchildDoc.session_id, "too deep"),
    ).rejects.toThrow(SESSION_NESTING_DEPTH_LIMIT);
  });

  test("refuses linking a child under a grandchild via setParentConversation and linkSessions", async () => {
    const w = makeWorld([
      makeConv("root"),
      makeConv("child", { parent_conversation_id: "root", is_subagent: true }),
      makeConv("grandchild", {
        parent_conversation_id: "child",
        is_subagent: true,
      }),
      makeConv("loose"),
    ]);

    await expect(
      (linkSessions as any)._handler(w.ctx, {
        parent_conversation_id: "grandchild",
        child_conversation_id: "loose",
      }),
    ).rejects.toThrow(SESSION_NESTING_DEPTH_LIMIT);

    await expect(
      (setParentConversation as any)._handler(w.ctx, {
        conversation_id: "loose",
        parent_conversation_id: "grandchild",
        api_token: "",
      }),
    ).rejects.toThrow();
  });

  test("reportNestingRefusal delivers the refusal to the grandchild's parent", async () => {
    const w = makeWorld([
      makeConv("root"),
      makeConv("child", { parent_conversation_id: "root", is_subagent: true }),
      makeConv("grandchild", {
        parent_conversation_id: "child",
        is_subagent: true,
      }),
    ]);

    const res = await (reportNestingRefusal as any)._handler(w.ctx, {
      child_session: "sid-grandchild",
      reason: `${SESSION_NESTING_DEPTH_LIMIT}: max depth reached`,
      requested_prompt: "run deeper worker",
    });

    expect(res).toEqual({ reported: true, parent_conversation_id: "child" });
    const sent = w.db._inserted.filter(
      (r: any) =>
        r.table === "pending_messages" &&
        String(r.doc.conversation_id) === "child",
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]!.doc.content).toContain(SESSION_NESTING_DEPTH_LIMIT);
    expect(sent[0]!.doc.content).toContain("run deeper worker");
  });

  test("reportNestingRefusal ignores message forks and bounds reason length", async () => {
    const w = makeWorld([
      makeConv("root"),
      makeConv("fork", {
        parent_conversation_id: "root",
        parent_message_uuid: "msg-1",
      }),
      makeConv("child", { parent_conversation_id: "root", is_subagent: true }),
    ]);

    expect(
      await (reportNestingRefusal as any)._handler(w.ctx, {
        child_session: "sid-fork",
        reason: `${SESSION_NESTING_DEPTH_LIMIT}: nope`,
      }),
    ).toEqual({ reported: false });

    const longReason = `${SESSION_NESTING_DEPTH_LIMIT}: ${"x".repeat(800)}`;
    const res = await (reportNestingRefusal as any)._handler(w.ctx, {
      child_session: "sid-child",
      reason: longReason,
    });
    expect(res.reported).toBe(true);
    const sent = w.db._inserted.filter(
      (r: any) =>
        r.table === "pending_messages" &&
        String(r.doc.conversation_id) === "root",
    );
    expect(sent[0]!.doc.content.length).toBeLessThan(700);
  });

  test("adminLinkChildrenBySessionId refuses linking under a grandchild", async () => {
    const w = makeWorld([
      makeConv("root"),
      makeConv("child", { parent_conversation_id: "root", is_subagent: true }),
      makeConv("grandchild", {
        parent_conversation_id: "child",
        is_subagent: true,
      }),
      makeConv("loose"),
    ]);

    await expect(
      (adminLinkChildrenBySessionId as any)._handler(w.ctx, {
        parent_session_id: "sid-grandchild",
        child_session_ids: ["sid-loose"],
        api_token: "",
      }),
    ).rejects.toThrow();
  });
});

describe("session nesting live agent limits", () => {
  test("caller subagent_caps cannot raise tree limit above default and linked dismissed children still count", async () => {
    const w = makeWorld([
      makeConv("root"),
      makeConv("c1", {
        parent_conversation_id: "root",
        is_subagent: true,
        inbox_dismissed_at: 100,
      }),
      makeConv("c2", { parent_conversation_id: "root", is_subagent: true }),
      makeConv("c3", { parent_conversation_id: "root", is_subagent: true }),
      makeConv("c4", { parent_conversation_id: "root", is_subagent: true }),
      makeConv("g1", { parent_conversation_id: "c1", is_subagent: true }),
      makeConv("g2", { parent_conversation_id: "c1", is_subagent: true }),
      makeConv("g3", { parent_conversation_id: "c2", is_subagent: true }),
    ]);

    await expect(
      w.spawnUnder("sid-root", "bypass attempt", {
        subagent_caps: { per_session: 50 },
      }),
    ).rejects.toThrow(SESSION_NESTING_TREE_LIMIT);
  });
  test("refuses the 9th live agent in a tree by default and allows again after one completes", async () => {
    const w = makeWorld([
      makeConv("root"),
      makeConv("c1", { parent_conversation_id: "root", is_subagent: true }),
      makeConv("c2", { parent_conversation_id: "root", is_subagent: true }),
      makeConv("c3", { parent_conversation_id: "root", is_subagent: true }),
      makeConv("c4", { parent_conversation_id: "root", is_subagent: true }),
      makeConv("g1", { parent_conversation_id: "c1", is_subagent: true }),
      makeConv("g2", { parent_conversation_id: "c1", is_subagent: true }),
      makeConv("g3", { parent_conversation_id: "c2", is_subagent: true }),
    ]);

    await expect(w.spawnUnder("sid-root", "ninth agent")).rejects.toThrow(
      SESSION_NESTING_TREE_LIMIT,
    );

    setEnv("SESSION_MACHINE_LIVE_LIMIT", "8");
    await w.db.patch("g3", {
      status: "completed",
      nesting_live_root_id: undefined,
      live_device_id: undefined,
    });
    const ok = await w.spawnUnder("sid-root", "eighth live agent");
    expect(ok.conversation_id).toBeTruthy();
  });

  test("honors SESSION_TREE_LIVE_LIMIT configuration", async () => {
    setEnv("SESSION_TREE_LIVE_LIMIT", "3");
    const w = makeWorld([
      makeConv("root"),
      makeConv("c1", { parent_conversation_id: "root", is_subagent: true }),
      makeConv("c2", { parent_conversation_id: "root", is_subagent: true }),
    ]);

    await expect(w.spawnUnder("sid-root", "fourth agent")).rejects.toThrow(
      SESSION_NESTING_TREE_LIMIT,
    );
  });

  test("derives machine limit from machine memory and refuses when full", async () => {
    expect(machineLiveLimitFromMemory(8 * GIB)).toBe(4);
    expect(machineLiveLimitFromMemory(2 * GIB)).toBe(2);

    const w = makeWorld(
      [
        makeConv("root"),
        makeConv("other1"),
        makeConv("other2"),
        makeConv("other3"),
      ],
      [
        {
          _id: "mr-1",
          user_id: OWNER,
          device_id: "mac-1",
          received_at: Date.now(),
          snapshot: {
            sample: {
              memoryTotal: 8 * GIB,
              memoryAvailable: 4 * GIB,
              logicalCpus: 8,
            },
          },
        },
      ],
    );

    await expect(w.spawnUnder("sid-root", "fifth on 8gb box")).rejects.toThrow(
      SESSION_NESTING_MACHINE_LIMIT,
    );
  });

  test("honors SESSION_MACHINE_LIVE_LIMIT configuration", async () => {
    setEnv("SESSION_MACHINE_LIVE_LIMIT", "2");
    const w = makeWorld([makeConv("root"), makeConv("other1")]);

    await expect(w.spawnUnder("sid-root", "third on box")).rejects.toThrow(
      SESSION_NESTING_MACHINE_LIMIT,
    );
  });
});

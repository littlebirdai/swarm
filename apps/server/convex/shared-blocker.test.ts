import type { Id } from "./_generated/dataModel";
import {
  fenceOwnedConversation,
  fencedSeed,
} from "../test-helpers/fenced-conversation.testkit";
import {
  ownedBootRow,
  remoteLaunchDevice,
} from "../test-helpers/execution-boot.testkit";
import { describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { makeFakeDb } from "./testDb";
import { createSessionFromCli } from "./spawn";
import { performSetThreadState, setThreadState } from "./sessionThreadState";
import { finalizeAnswer } from "./sessionDecisions";
import { subagentEnded } from "./subagentFleet";
import {
  recheckStartHold,
  resumeStartHold,
  settleSharedBlocker,
  settleStartFailure,
} from "./fleetBlockers";
import { recordStartFailure } from "./lib/crash-loop-hold.state";
import { internal } from "./_generated/api";
import { isStackedAsk } from "@codecast/inbox/inboxMembership";

const OWNER = "blocker-owner";
const PARENTS = [0, 1, 2, 3].map((n) => ({
  _id: `blocker-parent-${n}`,
  user_id: OWNER,
  session_id: `blocker-parent-uuid-${n}`,
  short_id: `blockp${n}`,
  git_root: "/repo",
  project_path: "/repo",
  owner_device_id: "mac",
  live_device_id: "mac",
  status: "active",
  message_count: 3,
}));

function world() {
  const db = makeFakeDb(
    fencedSeed({
      users: [{ _id: OWNER }],
      conversations: PARENTS.map((p) => ({ ...p })),
      devices: [remoteLaunchDevice(OWNER, "mac")],
      execution_daemon_boots: [ownedBootRow(OWNER, "mac")],
      machine_resources: [
        {
          user_id: OWNER,
          device_id: "mac",
          received_at: Date.now(),
          snapshot: { sample: { memoryTotal: 1024 * 1024 ** 3 } },
          history: [],
        },
      ],
    }),
  );
  const scheduled: { fn: string; delay: number; args: any }[] = [];
  const ctx = {
    db,
    scheduler: {
      runAfter: async (delay: number, fn: any, args: unknown) => {
        scheduled.push({ fn: getFunctionName(fn), delay, args });
        return null;
      },
    },
    auth: { getUserIdentity: async () => ({ subject: `${OWNER}|session` }) },
  };
  const spawn = async (
    prompt: string,
    caps: Record<string, number> = {},
    parent = PARENTS[0]!,
  ) =>
    (
      await (createSessionFromCli as any)._handler(ctx, {
        prompt,
        agent_type: "claude_code",
        project_path: "/repo",
        git_root: "/repo",
        parent_session: parent.session_id,
        spawner_session: parent.session_id,
        subagent_caps: caps,
        spawn_device_id: "mac",
      })
    ).conversation_id as string;
  const workers = async (count: number, caps: Record<string, number> = {}) => {
    const ids: string[] = [];
    for (let i = 0; i < count; i++)
      ids.push(await spawn(`task ${i}`, caps, PARENTS[Math.floor(i / 5)]));
    return ids;
  };
  const block = async (id: string, text: string) =>
    performSetThreadState(ctx as any, await db.get(id), text, "blocked");
  const cards = async () =>
    (await db.query("session_decisions").collect()).filter(
      (d: any) => d.shared_blocker_key,
    );
  const needsYou = async (ids: string[]) => {
    let n = 0;
    for (const id of ids)
      if ((await db.get(id)).thread_state_status === "blocked") n++;
    return n;
  };
  const resumeMessages = async () =>
    (await db.query("pending_messages").collect()).filter((m: any) =>
      String(m.client_id ?? "").startsWith("fleet-resume:"),
    );
  const answer = async (card: any, index: number) =>
    finalizeAnswer(
      ctx as any,
      card,
      { status: "answered", answer_index: index },
      { kind: "user", id: OWNER, user_id: OWNER as any },
      { deliver: false },
    );
  return {
    db,
    ctx,
    scheduled,
    workers,
    block,
    cards,
    needsYou,
    resumeMessages,
    answer,
  };
}

async function sharedCauseRun(count: number) {
  const w = world();
  const ids = await w.workers(count);
  for (const id of ids)
    await w.block(id, "API Error: 429 Too Many Requests from the provider");
  return { w, ids };
}

describe("the shared blocker card", () => {
  for (const count of [5, 20]) {
    test(`${count} workers blocked on one cause make one card, and one answer resumes them all`, async () => {
      const { w, ids } = await sharedCauseRun(count);
      const cards = await w.cards();
      expect(cards).toHaveLength(1);
      expect(cards[0].question).toBe(
        `Provider rate limit: ${count} workers are blocked`,
      );
      expect(cards[0].status).toBe("pending");
      for (const id of ids)
        expect((await w.db.get(id)).shared_blocker_id).toBe(cards[0]._id);
      expect(await w.needsYou(ids)).toBe(0);

      await w.answer(cards[0], 0);

      let resumed = 0;
      for (const id of ids) {
        const row = await w.db.get(id);
        if (!row.shared_blocker_id && row.subagent_slot === "running")
          resumed++;
      }
      expect(resumed).toBe(count);
      expect(await w.resumeMessages()).toHaveLength(count);
      expect((await w.db.get(cards[0]._id)).status).toBe("answered");
    });
  }

  test("a resume goes through the fleet queue and keeps its caps", async () => {
    const w = world();
    const ids = await w.workers(5, { per_session: 2 });
    for (const id of ids) {
      const row = await w.db.get(id);
      if (row.subagent_slot === "queued") {
        await w.db.patch(id, {
          subagent_slot: undefined,
          subagent_queued_start: undefined,
        });
        await fenceOwnedConversation(w.db, id as Id<"conversations">);
      }
    }
    for (const id of ids) await w.block(id, "You hit your usage limit");
    const [card] = await w.cards();
    await w.answer(card, 0);
    const slots: string[] = [];
    for (const id of ids) slots.push((await w.db.get(id)).subagent_slot);
    expect(slots.filter((s) => s === "running")).toHaveLength(2);
    expect(slots.filter((s) => s === "queued")).toHaveLength(3);
    expect(await w.resumeMessages()).toHaveLength(2);
  });

  test("different causes and ordinary blocked states make no shared card", async () => {
    const w = world();
    const ids = await w.workers(4);
    await w.block(ids[0]!, "OAuth token expired. Please run /login");
    await w.block(ids[1]!, "API Error: 429 Too Many Requests");
    await w.block(ids[2]!, "Waiting on Ana to choose the schema");
    await w.block(ids[3]!, "Need the design for the settings page");
    const cards = await w.cards();
    expect(cards.map((c: any) => c.shared_blocker.kind).sort()).toEqual([
      "auth_expired",
      "rate_limited",
    ]);
  });

  test("a killed worker leaves the card, and the card closes when none wait", async () => {
    const { w, ids } = await sharedCauseRun(2);
    const [card] = await w.cards();
    await subagentEnded(w.ctx, await w.db.get(ids[0]!), "killed");
    expect((await w.db.get(card._id)).question).toBe(
      "Provider rate limit: 1 worker is blocked",
    );
    await subagentEnded(w.ctx, await w.db.get(ids[1]!), "killed");
    const closed = await w.db.get(card._id);
    expect(closed.status).toBe("withdrawn");
    const inbox = await w.db.query("decision_inbox").collect();
    expect(inbox.every((r: any) => r.status === "done")).toBe(true);
  });

  test("a worker start failure on a shared cause joins the card and holds its start", async () => {
    const w = world();
    const ids = await w.workers(3);
    for (const id of ids)
      await settleStartFailure(
        w.ctx,
        id as any,
        { code: "AGENT_EXITED", message: "API Error: 401 Unauthorized" },
        Date.now(),
      );
    const cards = await w.cards();
    expect(cards).toHaveLength(1);
    expect(cards[0].shared_blocker.kind).toBe("auth_expired");
    for (const id of ids)
      expect((await w.db.get(id)).subagent_slot).toBeUndefined();
  });

  test("a crash-held worker frees its slot and gets one recheck however often it is reported", async () => {
    const w = world();
    const [id] = await w.workers(1);
    const now = Date.now();
    for (let i = 0; i < 6; i++)
      await recordStartFailure(
        w.ctx as any,
        id as any,
        now + i,
        "AGENT_EXITED: boom",
      );
    for (let i = 0; i < 4; i++)
      await settleStartFailure(
        w.ctx,
        id as any,
        { code: "AGENT_EXITED", message: "boom" },
        now + 10,
      );
    const recheck = getFunctionName(internal.fleetBlockers.recheckStartHold);
    expect(w.scheduled.filter((s) => s.fn === recheck)).toHaveLength(1);
    const row = await w.db.get(id!);
    expect(row.subagent_slot).toBeUndefined();
    expect(row.thread_state_status).toBe("blocked");
  });

  test("the end of a hold puts the worker back in the queue once, and a person's resume clears a stopped hold", async () => {
    const w = world();
    const [id] = await w.workers(1);
    const now = Date.now();
    for (let i = 0; i < 6; i++)
      await recordStartFailure(
        w.ctx as any,
        id as any,
        now + i,
        "AGENT_EXITED: boom",
      );
    await settleStartFailure(
      w.ctx,
      id as any,
      { code: "AGENT_EXITED", message: "boom" },
      now + 10,
    );
    const hold = (await w.db.get(id!)).start_hold;
    await w.db.patch(id!, {
      start_hold: { ...hold, held_until: now - 1, recheck_at: now - 1 },
    });
    await (recheckStartHold as any)._handler(w.ctx, { conversation_id: id });
    await (recheckStartHold as any)._handler(w.ctx, { conversation_id: id });
    const released = await w.db.get(id!);
    expect(released.subagent_slot).toBe("running");
    expect(await w.resumeMessages()).toHaveLength(1);

    await w.db.patch(id!, {
      subagent_slot: undefined,
      start_hold: { failures: [], level: 4, stopped: true, reason: "boom" },
    });
    await (recheckStartHold as any)._handler(w.ctx, { conversation_id: id });
    expect((await w.db.get(id!)).subagent_slot).toBeUndefined();
    expect(
      await (resumeStartHold as any)._handler(w.ctx, { conversation_id: id }),
    ).toEqual({ resumed: true });
    const resumed = await w.db.get(id!);
    expect(resumed.start_hold).toBeUndefined();
    expect(resumed.subagent_slot).toBe("running");
  });

  test("the card is a stacked ask while pending and settles on its answer", async () => {
    const { w, ids } = await sharedCauseRun(3);
    const [card] = await w.cards();
    expect(card.blocking).toBe(true);
    expect(card.silent).toBe(true);
    expect(isStackedAsk(card)).toBe(true);
    await w.answer(card, 0);
    expect(isStackedAsk(await w.db.get(card._id))).toBe(false);
    for (const id of ids)
      expect((await w.db.get(id)).thread_state_status).toBeUndefined();
  });

  test("workers in different workspaces and repositories never share a card", async () => {
    const w = world();
    const ids = await w.workers(6);
    const shared = { is_private: false };
    const patches = [
      { ...shared, team_id: "team-a" },
      { ...shared, team_id: "team-a" },
      { ...shared, team_id: "team-b" },
      { team_id: "team-a", is_private: true },
      {
        ...shared,
        team_id: "team-a",
        git_remote_url: "git@github.com:org/app.git",
      },
      {
        ...shared,
        team_id: "team-a",
        git_remote_url: "git@github.com:org/web.git",
      },
    ];
    for (let i = 0; i < 4; i++) await w.db.patch(ids[i]!, patches[i]!);
    for (const id of ids.slice(0, 4))
      await w.block(id, "API Error: 429 Too Many Requests");
    await w.db.patch(ids[4]!, patches[4]!);
    await w.db.patch(ids[5]!, patches[5]!);
    await w.block(ids[4]!, "CI on main is red: typecheck fails");
    await w.block(ids[5]!, "CI on main is red: typecheck fails");
    const cards = await w.cards();
    const rate = cards.filter(
      (c: any) => c.shared_blocker.kind === "rate_limited",
    );
    expect(rate.map((c: any) => c.shared_blocker.workspace).sort()).toEqual([
      "team:team-a",
      "team:team-b",
      `user:${OWNER}`,
    ]);
    const personal = rate.find(
      (c: any) => c.shared_blocker.workspace === `user:${OWNER}`,
    );
    expect(personal.team_id).toBeUndefined();
    expect(
      cards.filter((c: any) => c.shared_blocker.kind === "main_broken"),
    ).toHaveLength(2);
    const teamA = rate.find(
      (c: any) => c.shared_blocker.workspace === "team:team-a",
    );
    expect(teamA.team_id).toBe("team-a");
    expect(teamA.question).toBe("Provider rate limit: 2 workers are blocked");
    await w.answer(teamA, 0);
    expect((await w.db.get(ids[2]!)).shared_blocker_id).toBe(
      rate.find((c: any) => c.shared_blocker.workspace === "team:team-b")._id,
    );
    expect((await w.db.get(ids[3]!)).shared_blocker_id).toBe(personal._id);
  });

  test("a worker that moved to another workspace is not resumed by the old card", async () => {
    const { w, ids } = await sharedCauseRun(2);
    const [card] = await w.cards();
    await w.db.patch(ids[1]!, { team_id: "team-b", is_private: false });
    await w.answer(card, 0);
    expect((await w.db.get(ids[0]!)).shared_blocker_id).toBeUndefined();
    const moved = await w.db.get(ids[1]!);
    expect(moved.shared_blocker_id).toBeDefined();
    expect(String(moved.shared_blocker_id)).not.toBe(String(card._id));
  });

  test("a shared cause is routed before the blocked worker ends, so its worktree and lead are left alone", async () => {
    const w = world();
    const [id] = await w.workers(1);
    await w.db.patch(id!, {
      merge_back_on_done: true,
      worktree_path: "/repo/.worktrees/w1",
    });
    await w.block(id!, "API Error: 401 Unauthorized");
    const row = await w.db.get(id!);
    expect(row.merge_back).toBeUndefined();
    expect(row.thread_state_status).toBe("dormant");
    expect(row.subagent_slot).toBeUndefined();
    const leadNotes = (await w.db.query("pending_messages").collect()).filter(
      (m: any) => String(m.client_id ?? "").startsWith("merge-back:"),
    );
    expect(leadNotes).toHaveLength(0);
  });

  test("a worker that declares working again leaves the card", async () => {
    const { w, ids } = await sharedCauseRun(2);
    const [card] = await w.cards();
    await performSetThreadState(
      w.ctx as any,
      await w.db.get(ids[0]!),
      "Back on the parser",
      "working",
    );
    const row = await w.db.get(ids[0]!);
    expect(row.shared_blocker_id).toBeUndefined();
    expect(row.thread_state).toBe("Back on the parser");
    expect((await w.db.get(card._id)).question).toBe(
      "Provider rate limit: 1 worker is blocked",
    );
  });

  test("a withdrawn or dismissed card still moves every worker out of the wait", async () => {
    const { w, ids } = await sharedCauseRun(2);
    const [card] = await w.cards();
    await settleSharedBlocker(w.ctx, card, { status: "withdrawn" }, Date.now());
    for (const id of ids) {
      const row = await w.db.get(id);
      expect(row.shared_blocker_id).toBeUndefined();
      expect(row.thread_state_status).toBeUndefined();
      expect(row.subagent_slot).toBe("running");
    }
    const notes = await w.resumeMessages();
    expect(notes.every((m: any) => m.content.includes("was dismissed"))).toBe(
      true,
    );
  });

  test("an early recheck reschedules itself and admits the start once the hold ends", async () => {
    const w = world();
    const [id] = await w.workers(1);
    const now = Date.now();
    for (let i = 0; i < 6; i++)
      await recordStartFailure(
        w.ctx as any,
        id as any,
        now + i,
        "AGENT_EXITED: boom",
      );
    await settleStartFailure(
      w.ctx,
      id as any,
      { code: "AGENT_EXITED", message: "boom" },
      now + 10,
    );
    const recheck = getFunctionName(internal.fleetBlockers.recheckStartHold);
    w.scheduled.length = 0;
    await (recheckStartHold as any)._handler(w.ctx, { conversation_id: id });
    expect(w.scheduled.filter((s) => s.fn === recheck)).toHaveLength(1);
    expect(w.scheduled[0]!.delay).toBeGreaterThan(29 * 60_000);
    expect((await w.db.get(id!)).subagent_slot).toBeUndefined();
    const hold = (await w.db.get(id!)).start_hold;
    await w.db.patch(id!, {
      start_hold: { ...hold, held_until: Date.now() - 1 },
    });
    await (recheckStartHold as any)._handler(w.ctx, { conversation_id: id });
    const released = await w.db.get(id!);
    expect(released.subagent_slot).toBe("running");
    expect(released.thread_state_status).toBeUndefined();
  });

  test("a standalone session gets the same recheck and is woken when its hold ends", async () => {
    const w = world();
    const id = PARENTS[1]!._id;
    const now = Date.now();
    for (let i = 0; i < 6; i++)
      await recordStartFailure(
        w.ctx as any,
        id as any,
        now + i,
        "AGENT_EXITED: boom",
      );
    await settleStartFailure(
      w.ctx,
      id as any,
      { code: "AGENT_EXITED", message: "boom" },
      now + 10,
    );
    const recheck = getFunctionName(internal.fleetBlockers.recheckStartHold);
    expect(w.scheduled.filter((s) => s.fn === recheck)).toHaveLength(1);
    const hold = (await w.db.get(id)).start_hold;
    await w.db.patch(id, {
      start_hold: { ...hold, held_until: Date.now() - 1 },
    });
    await (recheckStartHold as any)._handler(w.ctx, { conversation_id: id });
    const wakes = (await w.db.query("pending_messages").collect()).filter(
      (m: any) => String(m.client_id ?? "").startsWith(`resume:${id}:`),
    );
    expect(wakes).toHaveLength(1);
  });

  test("clearing thread state with empty text detaches the worker and closes an empty card", async () => {
    const { w, ids } = await sharedCauseRun(1);
    const [card] = await w.cards();
    const res = await (setThreadState as any)._handler(w.ctx, {
      session: ids[0]!,
      text: "",
    });
    expect(res.cleared).toBe(true);
    const row = await w.db.get(ids[0]!);
    expect(row.shared_blocker_id).toBeUndefined();
    expect(row.thread_state).toBeUndefined();
    expect(row.thread_state_status).toBeUndefined();
    expect((await w.db.get(card._id)).status).toBe("withdrawn");
  });
});

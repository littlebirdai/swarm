import { registerFixtureBoot } from "../test-helpers/execution-boot.testkit";
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { countDatabaseReads } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import {
  boot,
  machine,
  setupRunLease,
} from "../test-helpers/run-lease.testkit";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { EXECUTION_PROTOCOL_CAPABILITIES } from "./executionBindings";
import { executionWorkFor } from "./lib/execution-work.feed";
import { makeSessionStartsDb } from "./lib/sessionStarts";

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

const project_path = "/fixture";
const handshake = {
  daemon_boot_id: boot,
  protocol_version: 1,
  capabilities: [...EXECUTION_PROTOCOL_CAPABILITIES],
};

async function twoSessions() {
  const f = await setupRunLease();
  await f.t.run(async ({ db }) => {
    await fixtureRows(db, "execution work idle").device(f.owner, {
      device_id: machine,
      last_seen: Date.now(),
      local_project_roots: [project_path],
    });
  });
  await registerFixtureBoot(f.t, {
    owner_device_id: machine,
    daemon_boot_id: boot,
    owned_agents: ["codex"],
    api_token: f.bearer,
  });
  const spawn = async () =>
    (
      await f.t.mutation(api.spawn.createSessionFromCli, {
        api_token: f.bearer,
        agent_type: "codex",
        project_path,
        prompt: "Start work",
      })
    ).conversation_id as Id<"conversations">;
  const live = await spawn();
  const finished = await spawn();
  const work = async () =>
    (
      await f.t.query(api.executionBindings.listExecutionWork, {
        owner_device_id: machine,
        api_token: f.bearer,
        ...handshake,
      })
    ).work.map((item: any) => item.conversationId);
  const idle = (conversation: Id<"conversations">) =>
    f.t.run(
      async ({ db }) =>
        (
          await db
            .query("conversation_execution_heads")
            .withIndex("by_conversation", (q) =>
              q.eq("conversation_id", conversation),
            )
            .unique()
        )?.execution_idle ?? false,
    );
  const patchConversation = (
    conversation: Id<"conversations">,
    fields: Record<string, unknown>,
  ) =>
    f.t.run(({ db }) =>
      makeSessionStartsDb(db, db).patch(conversation, fields),
    );
  return { ...f, live, finished, work, idle, patchConversation };
}

test("a finished session's head leaves the feed's scan and comes back when the session resumes", async () => {
  const f = await twoSessions();
  expect(await f.work()).toEqual(
    expect.arrayContaining([String(f.live), String(f.finished)]),
  );
  expect(await f.idle(f.finished)).toBe(false);

  await f.patchConversation(f.finished, { status: "completed" });
  expect(await f.idle(f.finished)).toBe(true);
  expect(await f.idle(f.live)).toBe(false);
  const work = await f.work();
  expect(work).toContain(String(f.live));
  expect(work).not.toContain(String(f.finished));

  await f.patchConversation(f.finished, { status: "active" });
  expect(await f.idle(f.finished)).toBe(false);
  expect(await f.work()).toContain(String(f.finished));
});

test("stopped, held and safety-blocked sessions are each idle while their card says so", async () => {
  const f = await twoSessions();
  for (const [stop, resume] of [
    [{ execution_stopped: true }, { execution_stopped: undefined }],
    [
      { start_hold: { failures: [], level: 1, stopped: true } },
      { start_hold: undefined },
    ],
    [
      { pending_api_error_kind: "safety" },
      { pending_api_error_kind: undefined },
    ],
    [{ inbox_killed_at: 1 }, { inbox_killed_at: undefined }],
  ] as const) {
    await f.patchConversation(f.finished, stop);
    expect(await f.idle(f.finished)).toBe(true);
    expect(await f.work()).not.toContain(String(f.finished));
    await f.patchConversation(f.finished, resume);
    expect(await f.idle(f.finished)).toBe(false);
    expect(await f.work()).toContain(String(f.finished));
  }
});

test("the feed reads no session card for an idle head", async () => {
  const f = await twoSessions();
  const cardReads = () =>
    f.t.run(async (ctx) => {
      const counted = countDatabaseReads(ctx.db);
      await executionWorkFor(
        { ...ctx, db: counted.db } as any,
        f.owner,
        machine,
        true,
        handshake,
      );
      return counted.reads.filter((table) => table === "session_starts").length;
    });
  const before = await cardReads();
  await f.patchConversation(f.finished, { status: "completed" });
  expect(await cardReads()).toBe(before - 1);
});

test("the backfill marks heads whose card was already idle before the flag existed", async () => {
  const f = await twoSessions();
  await f.patchConversation(f.finished, { status: "completed" });
  await f.t.run(async ({ db }) => {
    const head = await db
      .query("conversation_execution_heads")
      .withIndex("by_conversation", (q) => q.eq("conversation_id", f.finished))
      .unique();
    await db.patch(head!._id, { execution_idle: undefined });
  });
  expect(await f.idle(f.finished)).toBe(false);
  await f.t.mutation(internal.executionBindings.markIdleExecutionHeads, {});
  expect(await f.idle(f.finished)).toBe(true);
  expect(await f.idle(f.live)).toBe(false);
});

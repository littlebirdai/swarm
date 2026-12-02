import { expect, test } from "bun:test";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import { enqueueKillAndResume } from "./lib/sessionRestartHelpers";
import { WATCH_ONLY_ADOPT_FIRST } from "./lib/watch-adopt.state";
import { heldReason } from "./sessionMigrations";

type Observed = Awaited<ReturnType<typeof observedSession>>;

async function observedSession() {
  const t = serverTest();
  const { user, conversation } = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "watch-only control");
    const user = await rows.user();
    await rows.ownedDevice(user, { device_id: "source" });
    await rows.ownedDevice(user, { device_id: "target" });
    const conversation = await rows.conversation(user, {
      agent_type: "codex",
      owner_device_id: "source",
      project_path: "/fixture/project",
      git_root: "/fixture/project",
      message_count: 2,
    });
    return { user, conversation };
  });
  const caller = asUser(t, user);
  const snapshot = () =>
    t.run(async ({ db }) => ({
      conversation: await db.get(conversation),
      commands: await db.query("daemon_commands").collect(),
      heads: await db.query("conversation_execution_heads").collect(),
    }));
  return { t, user, conversation, caller, snapshot };
}

const controls: Array<[string, (f: Observed) => Promise<unknown>]> = [
  [
    "restartSession",
    ({ caller, conversation }) =>
      caller.mutation(api.sessionRestart.restartSession, {
        conversation_id: conversation,
      }),
  ],
  [
    "enqueueKillAndResume",
    ({ t, user, conversation }) =>
      t.run(async (ctx) =>
        enqueueKillAndResume(
          ctx as never,
          user as Id<"users">,
          (await ctx.db.get(conversation))!,
        ),
      ),
  ],
  [
    "moveSessionToDevice",
    ({ caller, conversation }) =>
      caller.mutation(api.devices.moveSessionToDevice, {
        conversation_id: conversation,
        owner_device_id: "target",
        project_path: "/fixture/project",
      }),
  ],
  [
    "moveToRemote",
    ({ caller, conversation }) =>
      caller.mutation(api.devices.moveToRemote, {
        conversation_id: conversation,
        to_device_id: "target",
      }),
  ],
  [
    "reassignToDevice",
    ({ caller, conversation }) =>
      caller.mutation(api.devices.reassignToDevice, {
        conversation_id: conversation,
        device_id: "target",
      }),
  ],
  [
    "reparentSessionToDevice",
    ({ caller, conversation }) =>
      caller.mutation(api.devices.reparentSessionToDevice, {
        session_id: conversation,
        device_id: "target",
      }),
  ],
  [
    "switchSessionAgent",
    ({ caller, conversation }) =>
      caller.mutation(api.sessionControl.switchSessionAgent, {
        conversation_id: conversation,
        agent_type: "claude_code",
      }),
  ],
  [
    "switchSessionProject",
    ({ caller, conversation }) =>
      caller.mutation(api.sessionControl.switchSessionProject, {
        conversation_id: conversation,
        project_path: "/fixture/other",
      }),
  ],
];

test.each(controls)(
  "%s refuses a watch-only session and writes nothing",
  async (_name, control) => {
    const f = await observedSession();
    const before = await f.snapshot();
    await expect(control(f)).rejects.toThrow(WATCH_ONLY_ADOPT_FIRST);
    const after = await f.snapshot();
    expect(after).toEqual(before);
    expect(after.commands).toEqual([]);
    expect(after.heads).toEqual([]);
  },
);

test("a bulk migration holds a watch-only session instead of planning a move", () => {
  const facts = {
    live: new Set<string>(),
    stepRefs: new Set<string>(),
    runParents: new Set<string>(),
  };
  expect(heldReason({ _id: "observed", session_id: "s" }, facts)).toBe(
    WATCH_ONLY_ADOPT_FIRST,
  );
});

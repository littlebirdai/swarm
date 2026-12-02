import { expect, test } from "bun:test";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

const machine = "fork-machine";

async function forkWorld() {
  const t = serverTest();
  const ids = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "fork owned launch");
    const user = await rows.user();
    await rows.ownedDevice(user, { device_id: machine });
    const parent = await rows.ownedConversation(
      user,
      {
        agent_type: "claude_code",
        status: "active",
        owner_device_id: machine,
        project_path: "/fixture/project",
        git_root: "/fixture/project",
      },
      { agent: "claude", ownerDeviceId: machine },
    );
    await rows.message(parent, { role: "user", content: "start" });
    return { user, parent };
  });
  const fork = (direction?: string) =>
    asUser(t, ids.user).mutation(api.conversationForks.forkFromMessage, {
      conversation_id: String(ids.parent),
      session_id: `fork-${crypto.randomUUID()}`,
      ...(direction ? { direction } : {}),
    });
  const inspect = (branch: Id<"conversations">) =>
    t.run(async ({ db }) => ({
      row: await db.get(branch),
      bindings: (await db.query("execution_bindings").collect()).filter(
        (binding) => binding.conversation_id === branch,
      ),
      messages: (await db.query("pending_messages").collect()).filter(
        (message) => message.conversation_id === branch,
      ),
      commands: await db.query("daemon_commands").collect(),
    }));
  return { fork, inspect };
}

test("a fork with a direction starts fenced and queues the direction on the fenced rail", async () => {
  const w = await forkWorld();
  const result = await w.fork("try the other parser");
  const state = await w.inspect(result.conversation_id);
  expect(state.row?.execution_protocol_state).toBe("fenced");
  expect(state.bindings).toMatchObject([
    { owner_device_id: machine, project_path: "/fixture/project" },
  ]);
  expect(state.messages).toMatchObject([
    {
      _id: result.seed_message_id,
      content: "try the other parser",
      human: true,
      execution_epoch: 1,
      conversation_sequence: 1,
    },
  ]);
  expect(state.commands).toEqual([]);
});

test("a fork without a direction starts fenced with nothing queued", async () => {
  const w = await forkWorld();
  const result = await w.fork();
  const state = await w.inspect(result.conversation_id);
  expect(state.row?.execution_protocol_state).toBe("fenced");
  expect(state.bindings).toHaveLength(1);
  expect(state.messages).toEqual([]);
  expect(result.seed_message_id).toBeUndefined();
  expect(state.commands).toEqual([]);
});

import { expect, test } from "bun:test";
import { OWNED_RUNTIMES } from "@codecast/agent-clients/executionBinding";
import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import { asUser } from "../test-helpers/database.testkit";
import { recordDocuments } from "../test-helpers/document-reads.testkit";
import {
  boot,
  machine,
  setupRunLease,
} from "../test-helpers/run-lease.testkit";
import { api } from "./_generated/api";
import { EXECUTION_PROTOCOL_CAPABILITIES } from "./executionBindings";
import { sessionStartOf, syncSessionStart } from "./lib/sessionStarts";

const ownedHandle =
  OWNED_RUNTIMES.codex.checkpointPrefix +
  JSON.stringify({
    threadId: "thr_owned_lifecycle",
    sandbox: "read-only",
    approvalPolicy: "on-request",
  });

async function setupOwnedSession() {
  const f = await setupRunLease();
  await f.t.mutation(api.executionBindings.registerExecutionDaemonBoot, {
    owner_device_id: machine,
    daemon_boot_id: boot,
    api_token: f.bearer,
    owned_agents: ["codex"],
  });
  await f.t.run(async ({ db }) => {
    const binding = (await db.get(f.binding))!;
    await db.patch(f.binding, {
      handle: ownedHandle,
      capabilities: [...binding.capabilities, STEER_BATON_CAPABILITY],
      required_capabilities: [
        ...binding.required_capabilities,
        STEER_BATON_CAPABILITY,
      ],
    });
    await syncSessionStart(db, f.conversation);
  });
  return f;
}

function listWork(
  f: Awaited<ReturnType<typeof setupRunLease>>,
  daemonBootId = boot,
) {
  return f.t.query(api.executionBindings.listExecutionWork, {
    owner_device_id: machine,
    daemon_boot_id: daemonBootId,
    protocol_version: 1,
    capabilities: [...EXECUTION_PROTOCOL_CAPABILITIES],
    api_token: f.bearer,
    owned_agents: ["codex"],
  });
}

test("killing an owned session removes it from executionWorkFor across polls and daemon restarts", async () => {
  const f = await setupOwnedSession();
  expect(await listWork(f)).toHaveLength(1);

  await asUser(f.t, f.owner).mutation(api.sessionRestart.killSession, {
    conversation_id: f.conversation,
    mark_completed: true,
  });

  const card = await f.t.run(({ db }) => sessionStartOf(db, f.conversation));
  expect(card?.execution_stopped).toBe(true);

  const afterKill = await recordDocuments(() => listWork(f));
  expect(afterKill.result).toEqual([]);
  expect(afterKill.reads.has(f.conversation)).toBe(false);

  const nextBoot = "daemon-boot-after-restart";
  await f.t.mutation(api.executionBindings.registerExecutionDaemonBoot, {
    owner_device_id: machine,
    daemon_boot_id: nextBoot,
    api_token: f.bearer,
    owned_agents: ["codex"],
  });
  expect(await listWork(f, nextBoot)).toEqual([]);
});

test("executionWorkFor excludes a killed session even with an unbackfilled session_starts card", async () => {
  const f = await setupOwnedSession();
  await f.t.run(async ({ db }) => {
    const card = await sessionStartOf(db, f.conversation);
    if (!card) throw new Error("Expected a session card");
    await db.patch(card._id, { execution_stopped: undefined });
    await db.patch(f.conversation, { inbox_killed_at: Date.now() });
  });

  const work = await recordDocuments(() => listWork(f));
  expect(work.result).toEqual([]);
  expect(work.reads.has(f.conversation)).toBe(true);
});

test("restarting a killed owned session routes through requestOwnedResume without legacy commands", async () => {
  const f = await setupOwnedSession();
  await asUser(f.t, f.owner).mutation(api.sessionRestart.killSession, {
    conversation_id: f.conversation,
    mark_completed: true,
  });
  expect(await listWork(f)).toEqual([]);

  const beforeCommands = await f.t.run(({ db }) =>
    db.query("daemon_commands").collect(),
  );

  await asUser(f.t, f.owner).mutation(api.sessionRestart.restartSession, {
    conversation_id: f.conversation,
  });

  const afterCommands = await f.t.run(({ db }) =>
    db.query("daemon_commands").collect(),
  );
  const added = afterCommands.slice(beforeCommands.length);
  expect(added).toEqual([]);

  const conv = await f.t.run(({ db }) => db.get(f.conversation));
  expect(conv?.inbox_killed_at).toBeUndefined();
  expect(conv?.status).toBe("active");

  const head = await f.t.run(({ db }) => db.get(f.head));
  expect(head?.resume_generation).toBe(1);

  const work = await listWork(f);
  expect(work).toHaveLength(1);
  expect(work[0]?.resumeGeneration).toBe(1);
});

test("sendEscapeToSession stamps the open turn and run on the escape command for fenced sessions", async () => {
  const f = await setupOwnedSession();
  await f.t.run(({ db }) =>
    db.insert("run_turn_projections", {
      conversation_id: f.conversation,
      owner_user_id: f.owner,
      binding_id: f.binding,
      run: 1,
      status: "active",
      turn_ids: ["turn-active-7"],
      open_turn: { id: "turn-active-7", prompt_ids: [] },
      received_at: Date.now(),
    }),
  );

  await asUser(f.t, f.owner).mutation(api.sessionRestart.sendEscapeToSession, {
    conversation_id: f.conversation,
    pressed_at: Date.now(),
  });

  const commands = await f.t.run(({ db }) =>
    db.query("daemon_commands").collect(),
  );
  const escape = commands.find((cmd) => cmd.command === "escape");
  expect(escape).toBeDefined();
  expect(JSON.parse(escape!.args)).toMatchObject({
    conversation_id: f.conversation,
    run: 1,
    turn: "turn-active-7",
  });
});

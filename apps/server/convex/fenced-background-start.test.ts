import { registerFixtureBoot } from "../test-helpers/execution-boot.testkit";
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { fixtureRows } from "../test-helpers/rows.testkit";
import {
  boot,
  machine,
  ownedRuntimeCapabilities,
  setupRunLease,
} from "../test-helpers/run-lease.testkit";
import { api } from "./_generated/api";
import { EXECUTION_PROTOCOL_CAPABILITIES } from "./executionBindings";

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

const project_path = "/fixture";

async function onlineLocalMachine() {
  const f = await setupRunLease();
  await f.t.run(async ({ db }) => {
    const rows = fixtureRows(db, "fenced background start");
    await rows.device(f.owner, {
      device_id: machine,
      last_seen: Date.now(),
      local_project_roots: [project_path],
    });
    await rows.conversation(f.owner, {
      session_id: "spawner-session",
      agent_type: "codex",
      project_path,
      owner_device_id: machine,
    });
  });
  await registerFixtureBoot(f.t, {
    owner_device_id: machine,
    daemon_boot_id: boot,
    owned_agents: ["codex"],
    api_token: f.bearer,
  });
  const spawn = (extra: Record<string, unknown>) =>
    f.t.mutation(api.spawn.createSessionFromCli, {
      api_token: f.bearer,
      agent_type: "codex",
      project_path,
      prompt: "Start work",
      ...extra,
    });
  const work = async () =>
    (
      await f.t.query(api.executionBindings.listExecutionWork, {
        owner_device_id: machine,
        daemon_boot_id: boot,
        protocol_version: 1,
        capabilities: [...EXECUTION_PROTOCOL_CAPABILITIES],
        api_token: f.bearer,
      })
    ).work;
  return { ...f, spawn, work };
}

test("a session's plain spawn on an online local machine reaches the fenced feed as a background start", async () => {
  const f = await onlineLocalMachine();
  const background = await f.spawn({ spawner_session: "spawner-session" });
  const urgent = await f.spawn({
    spawner_session: "spawner-session",
    urgent: true,
  });
  const person = await f.spawn({});
  const rows = await f.t.run(async ({ db }) => ({
    background: await db.get(background.conversation_id),
    commands: await db.query("daemon_commands").collect(),
  }));
  expect(rows.background).toMatchObject({
    execution_protocol_state: "fenced",
    owner_device_id: machine,
    start_priority: "background",
  });
  expect(rows.commands).toEqual([]);
  const ours = new Set(
    [background, urgent, person].map((s) => String(s.conversation_id)),
  );
  const marks = Object.fromEntries(
    (await f.work())
      .filter((item: any) => ours.has(item.conversationId))
      .map((item: any) => [item.conversationId, item.startPriority ?? null]),
  );
  expect(marks).toEqual({
    [String(background.conversation_id)]: "background",
    [String(urgent.conversation_id)]: null,
    [String(person.conversation_id)]: null,
  });
});

test("a background start that the daemon already claimed is no longer marked as a fresh start", async () => {
  const f = await onlineLocalMachine();
  const background = await f.spawn({ spawner_session: "spawner-session" });
  const mark = async () =>
    (await f.work()).find(
      (item: any) => item.conversationId === String(background.conversation_id),
    )?.startPriority ?? null;
  expect(await mark()).toBe("background");
  expect(
    await f.t.mutation(api.executionBindings.claimExecutionStart, {
      conversation_id: background.conversation_id,
      api_token: f.bearer,
      owner_device_id: machine,
      epoch: 1,
      protocol_version: 1,
      configuration_revision: 1,
      required_capabilities: ownedRuntimeCapabilities(),
      daemon_boot_id: boot,
      proposed_operation_id: "launch",
    }),
  ).toMatchObject({ state: "claimed" });
  expect(await mark()).toBeNull();
});

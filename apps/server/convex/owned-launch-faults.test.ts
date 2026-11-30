import {
  fixtureAgentStatuses,
  registerFixtureBoot,
} from "../test-helpers/execution-boot.testkit";
import { requestOwnedRunStop } from "./lib/execution-binding.state";
import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import { EXECUTION_PROTOCOL_CAPABILITIES } from "./lib/execution-binding.validators";
import { expect, test } from "bun:test";
import type { OwnedAgent } from "@codecast/agent-clients/executionBinding";
import { asUser } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import {
  boot,
  machine,
  setupRunLease,
} from "../test-helpers/run-lease.testkit";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

async function device() {
  const f = await setupRunLease();
  await f.t.run(async ({ db }) => {
    await fixtureRows(db, "owned launch faults").device(f.owner, {
      device_id: machine,
      last_seen: Date.now(),
      local_project_roots: ["/fixture"],
    });
  });
  const register = (daemon_boot_id: string, owned_agents: OwnedAgent[]) =>
    registerFixtureBoot(f.t, {
      owner_device_id: machine,
      daemon_boot_id,
      api_token: f.bearer,
      owned_agents,
    });
  const bootRow = () =>
    f.t.run(async ({ db }) =>
      (await db.query("execution_daemon_boots" as never).collect()).at(0),
    );
  const post = (operation: string, body: object) =>
    f.t.fetch(`/edge/v1/${operation}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${f.bearer}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  return { ...f, register, bootRow, post };
}

test("a newer boot's registration replaces the older boot", async () => {
  const f = await device();
  await f.register(boot, ["claude"]);
  await f.register(`${boot}-next`, ["claude", "codex"]);
  expect(await f.bootRow()).toMatchObject({
    daemon_boot_id: `${boot}-next`,
    agent_statuses: [
      { agent: "codex", status: "owned" },
      { agent: "claude", status: "owned" },
    ],
  });
});

test("boot start allocates boot numbers and a late registration from an older boot is refused", async () => {
  const f = await device();
  const startBoot = (api.executionBindings as Record<string, unknown>)
    .startExecutionDaemonBoot;
  expect(startBoot).toBeDefined();
  const start = (daemon_boot_id: string) =>
    f.t.mutation(
      startBoot as never,
      {
        owner_device_id: machine,
        daemon_boot_id,
        api_token: f.bearer,
      } as never,
    ) as Promise<{ boot_number: number }>;
  const register = (
    daemon_boot_id: string,
    boot_number: number,
    registration_seq: number,
    owned_agents: OwnedAgent[],
  ) =>
    f.t.mutation(api.executionBindings.registerExecutionDaemonBoot, {
      owner_device_id: machine,
      daemon_boot_id,
      boot_number,
      registration_seq,
      api_token: f.bearer,
      agent_statuses: fixtureAgentStatuses({ owned_agents }),
    });
  const older = await start(boot);
  expect(await start(boot)).toEqual(older);
  const newer = await start(`${boot}-next`);
  expect(newer.boot_number).toBeGreaterThan(older.boot_number);
  expect(
    await register(`${boot}-next`, newer.boot_number, 2, ["claude", "codex"]),
  ).toEqual({ status: "accepted" });
  expect(
    await register(`${boot}-next`, newer.boot_number, 1, ["claude"]),
  ).toEqual({ status: "superseded" });
  await expect(
    register(boot, older.boot_number, 2, ["claude"]),
  ).rejects.toThrow(/stale_boot/u);
  expect(await f.bootRow()).toMatchObject({
    daemon_boot_id: `${boot}-next`,
  });
});

test("a failed probe fails new launches visibly instead of starting tmux", async () => {
  const f = await device();
  await f.register(boot, []);
  const conversation = (await asUser(f.t, f.owner).mutation(
    api.dispatch.dispatch,
    {
      action: "createSession",
      args: [
        {
          agent_type: "claude_code",
          project_path: "/fixture",
          session_id: "claude-probe-failed-session",
          target_device_id: machine,
        },
      ],
    },
  )) as Id<"conversations">;
  const state = await f.t.run(async ({ db }) => ({
    conversation: await db.get(conversation),
    commands: await db.query("daemon_commands").collect(),
  }));
  expect(state.commands).toHaveLength(0);
  expect(state.conversation?.session_error).toContain("Owned launch failed");
});

test("a device acknowledges reconciliation only for its current boot", async () => {
  const f = await device();
  await f.register(boot, ["claude"]);
  await f.t.mutation(api.executionBindings.startExecutionDaemonBoot, {
    owner_device_id: machine,
    daemon_boot_id: "next-boot",
    api_token: f.bearer,
  });
  const post = (daemonBoot: string) =>
    f.post("boot.reconciled", { v: 1, machine, boot: daemonBoot });
  expect(
    ((await f.bootRow()) as { reconciled_at?: number })?.reconciled_at,
  ).toBeUndefined();
  expect(await (await post(boot)).json()).toMatchObject({ status: "stale" });
  expect(await (await post("next-boot")).json()).toMatchObject({
    status: "recorded",
  });
  expect(await f.bootRow()).toMatchObject({
    reconciled_at: expect.any(Number),
  });
});

test("kill queues one named retirement and the current device confirms it independently of the binding", async () => {
  const f = await device();
  await f.register(boot, ["codex"]);
  await f.t.run(async (ctx) => {
    await ctx.db.patch(f.binding, {
      isolation: { isolated: true, worktree_name: "retire-me" },
      required_capabilities: [
        ...EXECUTION_PROTOCOL_CAPABILITIES,
        STEER_BATON_CAPABILITY,
      ],
    });
    await requestOwnedRunStop(ctx, f.conversation, false);
  });
  const feed = () =>
    f.t.query(api.executionBindings.listExecutionWork, {
      owner_device_id: machine,
      daemon_boot_id: boot,
      protocol_version: 1,
      capabilities: EXECUTION_PROTOCOL_CAPABILITIES,
      api_token: f.bearer,
    });
  expect((await feed()).pendingWorktreeRetirements).toEqual([]);
  await f.t.run(async (ctx) => {
    await requestOwnedRunStop(ctx, f.conversation, true);
    await requestOwnedRunStop(ctx, f.conversation, true);
  });
  const {
    pendingWorktreeRetirements: [retirement, ...duplicates],
  } = await feed();
  expect(duplicates).toEqual([]);
  expect(retirement).toMatchObject({
    conversationId: f.conversation,
    worktreeName: "retire-me",
    epoch: 1,
  });
  const confirm = await f.post("worktree-retirement.confirm", {
    v: 1,
    machine,
    boot,
    retirement_id: retirement!.id,
  });
  expect(await confirm.json()).toMatchObject({ status: "recorded" });
  expect((await feed()).pendingWorktreeRetirements).toEqual([]);
});

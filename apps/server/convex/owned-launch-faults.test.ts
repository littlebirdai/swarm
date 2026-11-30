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
    f.t.mutation(api.executionBindings.registerExecutionDaemonBoot, {
      owner_device_id: machine,
      daemon_boot_id,
      api_token: f.bearer,
      owned_agents,
    });
  const bootRow = () =>
    f.t.run(async ({ db }) =>
      (await db.query("execution_daemon_boots" as never).collect()).at(0),
    );
  return { ...f, register, bootRow };
}

test("a newer boot's registration replaces the older boot", async () => {
  const f = await device();
  await f.register(boot, ["claude"]);
  await f.register(`${boot}-next`, ["claude", "codex"]);
  expect(await f.bootRow()).toMatchObject({
    daemon_boot_id: `${boot}-next`,
    owned_agents: ["codex", "claude"],
  });
});

test.failing(
  "boot start allocates boot numbers and a late registration from an older boot is refused",
  async () => {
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
        owned_agents,
      } as never);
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
  },
);

test.failing(
  "a failed probe fails new launches visibly instead of starting tmux",
  async () => {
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
  },
);

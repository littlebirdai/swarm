import { expect, setSystemTime, test } from "bun:test";
import {
  boot,
  machine,
  setupRunLease,
  start,
} from "../test-helpers/run-lease.testkit";
import { installEdgePromptTestClock } from "../test-helpers/edge-prompt.testkit";
import { endApprovalRun } from "./lib/approval-run.state";
import { setCurrentExecutionEpoch } from "./lib/execution-binding.state";
import { publishReadyBindingInDb } from "./lib/execution-daemon.state";

installEdgePromptTestClock();

test("SC4: ending a run twice preserves the first run and card settlement", async () => {
  const f = await setupRunLease();
  expect((await f.claim("first")).status).toBe("granted");
  const card = await f.t.run(({ db }) =>
    db.insert("pending_permissions", {
      conversation_id: f.conversation,
      session_id: "provider",
      status: "pending",
      owner_user_id: f.owner,
      owner_device_id: machine,
      team_id: null,
      kind: "permission",
      class: "plain",
      action_key: "bash",
      aspects: [
        {
          class: "plain",
          permission: "bash",
          patterns: ["git status"],
          always: [],
        },
      ],
      policy_version: { team: 0, user: 0, device: 0 },
      request_key: "permission-request",
      run_id: "fenced:1",
      tool_name: "Bash",
      arguments_preview: "git status",
      created_at: start,
    }),
  );
  const end = (reason: string) =>
    f.t.run((ctx) =>
      endApprovalRun(ctx, f.conversation, reason, { runId: "fenced:1" }),
    );
  const read = () =>
    f.t.run(async ({ db }) => ({
      runs: await db.query("approval_runs").collect(),
      card: await db.get(card),
    }));

  await end("first_stop");
  const first = await read();
  expect(first.runs).toMatchObject([
    { status: "ended", ended_reason: "first_stop", ended_at: start },
  ]);
  expect(first.card).toMatchObject({
    status: "session_ended",
    resolved_at: start,
    answer: { type: "cancel" },
    settled_by: { kind: "system", reason: "session_ended" },
  });
  setSystemTime(new Date(start + 50));
  await f.t.run(({ db }) => {
    const readOnly = new Proxy(db, {
      get(target, property, receiver) {
        if (["insert", "patch", "replace", "delete"].includes(String(property)))
          throw new Error(`Unexpected approval run write: ${String(property)}`);
        return Reflect.get(target, property, receiver);
      },
    });
    return endApprovalRun({ db: readOnly }, f.conversation, "second_stop", {
      runId: "fenced:1",
    });
  });
  expect(await read()).toEqual(first);
});

test("SC1: changing the epoch ends the previous approval run", async () => {
  const f = await setupRunLease();
  expect((await f.claim("first")).status).toBe("granted");
  await f.t.run(async (ctx) => {
    const head = await ctx.db.get(f.head);
    expect(head).not.toBeNull();
    await setCurrentExecutionEpoch(ctx, head!, 2);
  });
  const result = await f.t.run(async ({ db }) => ({
    epoch: (await db.get(f.head))?.current_epoch,
    runs: await db.query("approval_runs").collect(),
  }));
  expect(result.epoch).toBe(2);
  expect(result.runs).toMatchObject([
    { run_id: "fenced:1", status: "ended", ended_reason: "epoch_changed" },
  ]);
});

test("SC5: a lease re-claim revives the same run row", async () => {
  const f = await setupRunLease();
  expect((await f.claim("first")).status).toBe("granted");
  const [first] = await f.t.run(({ db }) =>
    db.query("approval_runs").collect(),
  );
  setSystemTime(new Date(start + 31_000));
  expect((await f.claim("replacement")).status).toBe("granted");
  const rows = await f.t.run(({ db }) => db.query("approval_runs").collect());
  expect(rows).toMatchObject([
    { _id: first?._id, status: "live", run_id: "fenced:1" },
  ]);
  expect(rows[0]?.ended_at).toBeUndefined();
  expect(rows[0]?.ended_reason).toBeUndefined();
});

test("RR9: a boot still reconciling does not start approvals", async () => {
  const f = await setupRunLease();
  const registration = await f.t.run(({ db }) =>
    db.insert("execution_daemon_boots", {
      user_id: f.owner,
      owner_device_id: machine,
      daemon_boot_id: boot,
      registered_at: start,
      boot_number: 1,
      registration_seq: 1,
      agent_statuses: [],
    }),
  );
  const runs = () => f.t.run(({ db }) => db.query("approval_runs").collect());
  expect(await f.claim("waiting")).toMatchObject({
    status: "busy",
    reason: "boot_reconciling",
  });
  expect(await runs()).toEqual([]);
  await f.t.run(({ db }) => db.patch(registration, { reconciled_at: start }));
  expect(await f.claim("ready")).toMatchObject({ status: "granted" });
  expect(await runs()).toMatchObject([{ status: "live", run_id: "fenced:1" }]);
});

test.each([
  ["current", 1, true],
  ["pending", 2, false],
] as const)(
  "SC5 starts a fenced tmux approval run only for the current epoch: %s",
  async (_kind, epoch, live) => {
    const f = await setupRunLease();
    const result = await f.t.run(async (ctx) => {
      const existing = (await ctx.db.get(f.binding))!;
      const starting = {
        epoch,
        state: "starting" as const,
        transport: "tmux" as const,
        requires_run_lease: false,
      };
      if (epoch === 1) await ctx.db.patch(f.binding, starting);
      else {
        const { _id, _creationTime, ...fields } = existing;
        await ctx.db.insert("execution_bindings", { ...fields, ...starting });
        await ctx.db.patch(f.head, { pending_epoch: epoch });
      }
      const published = await publishReadyBindingInDb(ctx, f.owner, {
        conversationId: f.conversation,
        epoch,
        requestedAgent: "codex",
        actualAgent: "codex",
        transport: "tmux",
        handle: "pane",
        ownerDeviceId: machine,
        daemonBootId: boot,
        runtimeId: "runtime",
        operationId: "operation",
        appliedConfigurationRevision: 1,
        protocolVersion: 1,
        capabilities: existing.required_capabilities,
        now: start,
      });
      return { published, runs: await ctx.db.query("approval_runs").collect() };
    });
    expect(result.published).toMatchObject({ accepted: true });
    expect(result.runs).toHaveLength(live ? 1 : 0);
    if (live)
      expect(result.runs[0]).toMatchObject({
        run_id: "fenced:1",
        status: "live",
      });
  },
);

import { expect, test } from "bun:test";
import { workerHealthFields } from "@codecast/machines/worker-health";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import schema from "./schema";
import { enqueueServerMessage } from "./pendingMessages";

const modules = {
  "./_generated/server.ts": () => import("./_generated/server"),
  "./dispatch.ts": () => import("./dispatch"),
  "./executionBindings.ts": () => import("./executionBindings"),
  "./pendingMessages.ts": () => import("./pendingMessages"),
  "./sessionAdopt.ts": () => import("./sessionAdopt"),
  "./syncOutbox.ts": () => import("./syncOutbox"),
};

const machine = "adopt-machine";
const boot = "adopt-boot";
const token = "adopt-test-token";

async function fixture(offline = false) {
  const t = convexTest(schema, modules);
  const ids = await t.run(async ({ db }) => {
    const now = Date.now();
    const user = await db.insert("users", { name: "Runner" });
    const other = await db.insert("users", { name: "Other" });
    const conversation = await db.insert("conversations", {
      user_id: user,
      owner_device_id: machine,
      session_id: "observed-session",
      agent_type: "claude_code",
      project_path: "/workspace",
      status: "active",
      message_count: 0,
      is_private: true,
      started_at: now,
      updated_at: now,
    });
    const owner = await db.insert("session_owners", {
      conversation_id: conversation,
      user_id: user,
      added_by: user,
      added_at: now,
    });
    await db.insert("devices", {
      user_id: user,
      device_id: machine,
      label: "Laptop",
      platform: "darwin",
      last_seen: offline ? 1 : now,
      ...workerHealthFields(),
    });
    await db.insert("execution_daemon_boots", {
      user_id: user,
      owner_device_id: machine,
      daemon_boot_id: boot,
      boot_number: 1,
      registration_seq: 1,
      registered_at: now,
      reconciled_at: now,
      agent_statuses: [
        { agent: "claude", status: "owned" },
        { agent: "codex", status: "unsupported" },
      ],
    });
    await db.insert("api_tokens", {
      user_id: user,
      device_id: machine,
      token_hash: await hashToken(token),
      name: "test",
      created_at: now,
      last_used_at: now,
    });
    return { user, other, conversation, owner };
  });
  const viewer = t.withIdentity({ subject: `${ids.user}|session` });
  const conversation = { conversation_id: ids.conversation };
  const scope = {
    api_token: `${token}.${machine}`,
    owner_device_id: machine,
    daemon_boot_id: boot,
  };
  const daemon = { ...conversation, ...scope };
  return {
    ...ids,
    t,
    viewer,
    conversationArgs: conversation,
    daemon,
    read: () => viewer.query(api.sessionAdopt.getAdoptState, conversation),
    offer: (target_agent = "claude", target_transport = "sdk", retry = false) =>
      viewer.mutation(api.sessionAdopt.requestAdopt, {
        ...conversation,
        target_agent,
        target_transport,
        retry,
      }),
    list: (daemon_boot_id = boot) =>
      t.query(api.sessionAdopt.listAdoptions, { ...scope, daemon_boot_id }),
    claim: (adopt_epoch: number) =>
      t.mutation(api.sessionAdopt.claimAdopt, { ...daemon, adopt_epoch }),
    complete: (adopt_epoch: number, binding_epoch: number) =>
      t.mutation(api.sessionAdopt.completeAdopt, {
        ...daemon,
        adopt_epoch,
        binding_epoch,
      }),
    fail: (adopt_epoch: number) =>
      t.mutation(api.sessionAdopt.failAdopt, {
        ...daemon,
        adopt_epoch,
        reason: "Agent could not start",
      }),
    dismiss: () =>
      viewer.mutation(api.sessionAdopt.dismissAdoptFailure, conversation),
    row: () => t.run(({ db }) => db.get(ids.conversation)),
  };
}

test("an observed session is viewable and refuses remote input", async () => {
  const f = await fixture();
  expect(await f.read()).toMatchObject({
    state: { phase: "observed", adoptEpoch: 0 },
    canInjectRemoteInput: { allowed: false, reason: "watch_only_no_inject" },
    offeredOwnedAgents: ["claude"],
  });
  await expect(
    f.t
      .withIdentity({ subject: `${f.other}|session` })
      .query(api.sessionAdopt.getAdoptState, f.conversationArgs),
  ).rejects.toThrow();
});

test("the session creator adopts without a session owner row", async () => {
  const f = await fixture();
  await f.t.run(({ db }) => db.delete(f.owner));
  expect(await f.read()).toMatchObject({
    offeredOwnedAgents: ["claude"],
    canDismiss: true,
  });
  expect(await f.offer()).toMatchObject({
    ok: true,
    state: { phase: "adopt_requested", adoptEpoch: 1 },
  });
  expect(await f.claim(1)).toMatchObject({ ok: true });
  expect(await f.fail(1)).toMatchObject({ ok: true });
  expect(await f.dismiss()).toEqual({
    ok: true,
    state: { phase: "observed", adoptEpoch: 1 },
  });
});

test("a teammate with read access cannot adopt or dismiss", async () => {
  const f = await fixture();
  await f.t.run(async ({ db }) => {
    const team = await db.insert("teams", {
      name: "Team",
      invite_code: "ADOPT123",
      created_at: 1,
    });
    for (const user_id of [f.user, f.other])
      await db.insert("team_memberships", {
        user_id,
        team_id: team,
        role: "member",
        joined_at: 1,
      });
    await db.patch(f.conversation, { is_private: false, team_id: team });
  });
  const teammate = f.t.withIdentity({ subject: `${f.other}|session` });
  expect(
    await teammate.query(api.sessionAdopt.getAdoptState, f.conversationArgs),
  ).toMatchObject({ offeredOwnedAgents: [], canDismiss: false });
  expect(
    await teammate.mutation(api.sessionAdopt.requestAdopt, {
      ...f.conversationArgs,
      target_agent: "claude",
      target_transport: "sdk",
    }),
  ).toEqual({ ok: false, error: "unauthorized" });
  await f.offer();
  await f.claim(1);
  await f.fail(1);
  expect(
    await teammate.mutation(
      api.sessionAdopt.dismissAdoptFailure,
      f.conversationArgs,
    ),
  ).toEqual({ ok: false, error: "unauthorized" });
  expect((await f.row())?.watch_adopt?.phase).toBe("adopt_failed");
});

test("adoption requires an online, offered, structured channel", async () => {
  const f = await fixture();
  expect(await f.offer("codex", "app-server")).toEqual({
    ok: false,
    error: "no_owned_channel",
  });
  expect(await f.offer("claude", "tmux")).toEqual({
    ok: false,
    error: "unsupported_transport",
  });
  const offline = await fixture(true);
  expect(await offline.offer()).toEqual({
    ok: false,
    error: "no_owned_channel",
  });
});

test("one concurrent request wins and a daemon opens the owned epoch", async () => {
  const f = await fixture();
  const requests = await Promise.all([
    f.offer(),
    f.viewer.mutation(api.dispatch.dispatch, {
      action: "requestAdopt",
      args: [
        {
          ...f.conversationArgs,
          target_agent: "claude",
          target_transport: "sdk",
        },
      ],
    }),
  ]);
  expect(requests.filter((request) => request.ok)).toHaveLength(1);
  expect(requests).toContainEqual({ ok: false, error: "already_adopting" });
  expect(await f.list()).toEqual([
    { conversationId: f.conversation, adoptEpoch: 1 },
  ]);
  expect(await f.list("unregistered-boot")).toEqual([]);
  await expect(
    f.t.mutation(api.sessionAdopt.claimAdopt, {
      ...f.daemon,
      daemon_boot_id: "wrong",
      adopt_epoch: 1,
    }),
  ).rejects.toThrow();
  expect(await f.claim(1)).toMatchObject({
    ok: true,
    request: { target: { epoch: 1, transport: "sdk" } },
  });
  expect((await f.read()).state.phase).toBe("adopting");
  expect((await f.row())?.execution_protocol_state).toBeUndefined();
  expect(
    (
      await f.t.run(({ db }) =>
        db.query("conversation_execution_heads").first(),
      )
    )?.protocol_state,
  ).toBe("adopting");
  expect(await f.complete(1, 2)).toEqual({
    ok: false,
    error: "invalid_binding_epoch",
  });
  expect(await f.complete(1, 1)).toEqual({
    ok: false,
    error: "invalid_binding_epoch",
  });

  const required_capabilities = [
    "single-flight-binding",
    "delivery-permit-v1",
    "strict-agent-routing",
    "runtime-inspection-v1",
    "steer-baton-v1",
  ] as const;
  const claim = await f.t.mutation(api.executionBindings.claimExecutionStart, {
    ...f.daemon,
    epoch: 1,
    configuration_revision: 1,
    protocol_version: 1,
    proposed_operation_id: "start-adoption",
    required_capabilities: [...required_capabilities],
  });
  expect(claim.state).toBe("claimed");
  const ready = await f.t.mutation(api.executionBindings.publishReadyBinding, {
    ...f.daemon,
    epoch: 1,
    requested_agent: "claude",
    actual_agent: "claude",
    transport: "sdk",
    handle: "owned-claude-v1:checkpoint",
    runtime_id: "owned-runtime",
    operation_id: "start-adoption",
    applied_configuration_revision: 1,
    protocol_version: 1,
    capabilities: [...required_capabilities],
  });
  expect(ready.accepted).toBe(true);
  expect((await f.read()).canInjectRemoteInput).toEqual({
    allowed: false,
    reason: "adopt_in_progress",
  });
  expect(await f.complete(1, 1)).toMatchObject({
    ok: true,
    state: { phase: "owned", adoptEpoch: 1 },
  });
  expect((await f.read()).canInjectRemoteInput).toEqual({ allowed: true });
  expect((await f.row())?.execution_protocol_state).toBe("fenced");
  expect(await f.offer()).toEqual({ ok: false, error: "already_owned" });
});

test("failure keeps the observed session and retry advances the epoch", async () => {
  const f = await fixture();
  await f.offer();
  await f.claim(1);
  expect(await f.fail(1)).toMatchObject({
    ok: true,
    state: { phase: "adopt_failed", failureReason: "Agent could not start" },
  });
  expect((await f.row())?.session_id).toBe("observed-session");
  expect(await f.offer("claude", "sdk", true)).toMatchObject({
    ok: true,
    state: { phase: "adopt_requested", adoptEpoch: 2 },
  });
  expect(await f.claim(1)).toEqual({ ok: false, error: "stale_epoch" });
  expect(await f.complete(1, 1)).toEqual({ ok: false, error: "stale_epoch" });
  expect(await f.fail(1)).toEqual({ ok: false, error: "stale_epoch" });
  expect(await f.fail(2)).toMatchObject({
    ok: true,
    state: { phase: "adopt_failed" },
  });
  expect(await f.dismiss()).toEqual({
    ok: true,
    state: { phase: "observed", adoptEpoch: 2 },
  });
  expect(await f.offer()).toMatchObject({
    ok: true,
    state: { phase: "adopt_requested", adoptEpoch: 3 },
  });
});

test("closing an observed session invalidates its pending adoption", async () => {
  const f = await fixture();
  await f.offer();
  await f.t.run(({ db }) => db.patch(f.conversation, { status: "completed" }));
  expect(await f.claim(1)).toEqual({ ok: false, error: "session_closed" });
  expect((await f.row())?.watch_adopt?.phase).toBe("observed");
  expect(await f.list()).toEqual([]);
  expect((await f.read()).offeredOwnedAgents).toEqual([]);
});

const startCapabilities = [
  "single-flight-binding",
  "delivery-permit-v1",
  "strict-agent-routing",
  "runtime-inspection-v1",
  "steer-baton-v1",
] as const;

async function crashMidAdoption(
  f: Awaited<ReturnType<typeof fixture>>,
  stage: "starting" | "start-ambiguous" | "ready",
) {
  await f.offer();
  await f.claim(1);
  expect(
    (
      await f.t.mutation(api.executionBindings.claimExecutionStart, {
        ...f.daemon,
        epoch: 1,
        configuration_revision: 1,
        protocol_version: 1,
        proposed_operation_id: "start-adoption",
        required_capabilities: [...startCapabilities],
      })
    ).state,
  ).toBe("claimed");
  if (stage === "start-ambiguous")
    await f.t.run(async ({ db }) => {
      const binding = await db.query("execution_bindings").first();
      await db.patch(binding!._id, {
        state: "start-ambiguous",
        suspected_runtime_id: "lost-runtime",
      });
    });
  if (stage === "ready")
    expect(
      (
        await f.t.mutation(api.executionBindings.publishReadyBinding, {
          ...f.daemon,
          epoch: 1,
          requested_agent: "claude",
          actual_agent: "claude",
          transport: "sdk",
          handle: "owned-claude-v1:checkpoint",
          runtime_id: "owned-runtime",
          operation_id: "start-adoption",
          applied_configuration_revision: 1,
          protocol_version: 1,
          capabilities: [...startCapabilities],
        })
      ).accepted,
    ).toBe(true);
  await f.t.run(async ({ db }) => {
    const row = await db.query("execution_daemon_boots").first();
    await db.patch(row!._id, { daemon_boot_id: "adopt-boot-2" });
  });
  const restarted = { ...f.daemon, daemon_boot_id: "adopt-boot-2" };
  expect(
    await f.t.mutation(api.sessionAdopt.claimAdopt, {
      ...restarted,
      adopt_epoch: 1,
    }),
  ).toEqual({ ok: false, error: "adopt_boot_changed" });
  expect(
    await f.t.mutation(api.sessionAdopt.failAdopt, {
      ...restarted,
      adopt_epoch: 1,
      reason: "Machine restarted during adoption",
    }),
  ).toMatchObject({ ok: true, state: { phase: "adopt_failed" } });
  return restarted;
}

for (const [stage, retired] of [
  ["starting", "quarantined"],
  ["start-ambiguous", "quarantined"],
  ["ready", "stopped"],
] as const)
  test(`a restart while the adopted agent is ${stage} keeps retry and dismiss`, async () => {
    const f = await fixture();
    const restarted = await crashMidAdoption(f, stage);
    const heads = await f.t.run(({ db }) =>
      db.query("conversation_execution_heads").collect(),
    );
    expect(heads).toEqual([]);
    expect(
      (await f.t.run(({ db }) => db.query("execution_bindings").first()))
        ?.state,
    ).toBe(retired);
    expect(await f.read()).toMatchObject({
      state: { phase: "adopt_failed", adoptEpoch: 1 },
      offeredOwnedAgents: ["claude"],
      canDismiss: true,
    });
    expect(await f.offer("claude", "sdk", true)).toMatchObject({
      ok: true,
      state: { phase: "adopt_requested", adoptEpoch: 2 },
    });
    expect(
      await f.t.mutation(api.sessionAdopt.claimAdopt, {
        ...restarted,
        adopt_epoch: 2,
      }),
    ).toMatchObject({ ok: true, request: { target: { epoch: 2 } } });
  });

test("a restart mid-adoption can be dismissed back to observed", async () => {
  const f = await fixture();
  await crashMidAdoption(f, "starting");
  expect(await f.dismiss()).toEqual({
    ok: true,
    state: { phase: "observed", adoptEpoch: 1 },
  });
  expect(await f.offer()).toMatchObject({
    ok: true,
    state: { phase: "adopt_requested", adoptEpoch: 2 },
  });
});

test("closing a session mid-adoption shows it observed and retires the head", async () => {
  const f = await fixture();
  await f.offer();
  await f.claim(1);
  await f.t.run(({ db }) => db.patch(f.conversation, { status: "completed" }));
  expect((await f.read()).state).toEqual({ phase: "observed", adoptEpoch: 1 });
  expect(await f.fail(1)).toEqual({ ok: false, error: "session_closed" });
  expect((await f.row())?.watch_adopt?.phase).toBe("observed");
  expect(
    await f.t.run(({ db }) =>
      db.query("conversation_execution_heads").collect(),
    ),
  ).toEqual([]);
});

test("remote input is refused while an adoption is pending or failed", async () => {
  const f = await fixture();
  const send = () =>
    f.viewer.mutation(api.pendingMessages.sendMessageToSession, {
      ...f.conversationArgs,
      content: "hello",
      client_id: crypto.randomUUID(),
    });
  await f.offer();
  await expect(send()).rejects.toThrow("WATCH_ONLY_NO_INJECT");
  await f.claim(1);
  await expect(send()).rejects.toThrow("WATCH_ONLY_NO_INJECT");
  await f.fail(1);
  await expect(send()).rejects.toThrow("WATCH_ONLY_NO_INJECT");
  expect(
    await f.t.run(({ db }) => db.query("pending_messages").collect()),
  ).toEqual([]);
});

async function adopt(f: Awaited<ReturnType<typeof fixture>>) {
  const required_capabilities = [
    "single-flight-binding",
    "delivery-permit-v1",
    "strict-agent-routing",
    "runtime-inspection-v1",
    "steer-baton-v1",
  ] as const;
  await f.offer();
  await f.claim(1);
  await f.t.mutation(api.executionBindings.claimExecutionStart, {
    ...f.daemon,
    epoch: 1,
    configuration_revision: 1,
    protocol_version: 1,
    proposed_operation_id: "start-adoption",
    required_capabilities: [...required_capabilities],
  });
  await f.t.mutation(api.executionBindings.publishReadyBinding, {
    ...f.daemon,
    epoch: 1,
    requested_agent: "claude",
    actual_agent: "claude",
    transport: "sdk",
    handle: "owned-claude-v1:checkpoint",
    runtime_id: "owned-runtime",
    operation_id: "start-adoption",
    applied_configuration_revision: 1,
    protocol_version: 1,
    capabilities: [...required_capabilities],
  });
  expect(await f.complete(1, 1)).toMatchObject({ ok: true });
}

function personSend(f: Awaited<ReturnType<typeof fixture>>, client_id: string) {
  return f.viewer.mutation(api.pendingMessages.sendMessageToSession, {
    ...f.conversationArgs,
    content: "hello",
    client_id,
  });
}

test("a session that was never adopted refuses a person's message", async () => {
  const f = await fixture();
  await expect(personSend(f, "never-adopted")).rejects.toThrow(
    "WATCH_ONLY_NO_INJECT",
  );
  expect(
    await f.t.run(({ db }) => db.query("pending_messages").collect()),
  ).toEqual([]);
});

test("a server notice to a watch-only session is skipped and the caller's writes commit", async () => {
  const f = await fixture();
  const queued = await f.t.run(async (ctx) => {
    await ctx.db.patch(f.conversation, { title: "Caller wrote this" });
    return await enqueueServerMessage(
      ctx,
      await ctx.db.get(f.conversation),
      f.user,
      {
        content: "A decision was answered",
      },
    );
  });
  expect(queued).toBeNull();
  expect((await f.row())?.title).toBe("Caller wrote this");
  expect(
    await f.t.run(({ db }) => db.query("pending_messages").collect()),
  ).toEqual([]);
});

test("an adopted session takes a person's message on the fenced rail", async () => {
  const f = await fixture();
  await adopt(f);
  await personSend(f, "after-adopt");
  const rows = await f.t.run(({ db }) =>
    db.query("pending_messages").collect(),
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    content: "hello",
    delivery_id: "after-adopt",
    execution_epoch: 1,
  });
});

import { expect, test } from "bun:test";
import { workerHealthFields } from "@codecast/machines/worker-health";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import schema from "./schema";

const modules = {
  "./_generated/server.ts": () => import("./_generated/server"),
  "./dispatch.ts": () => import("./dispatch"),
  "./executionBindings.ts": () => import("./executionBindings"),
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

test("view access alone cannot request adoption", async () => {
  const f = await fixture();
  await f.t.run(({ db }) => db.delete(f.owner));
  expect(await f.offer()).toEqual({ ok: false, error: "unauthorized" });
  expect((await f.row())?.watch_adopt).toBeUndefined();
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

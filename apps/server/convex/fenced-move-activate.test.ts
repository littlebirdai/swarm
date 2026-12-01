import { formatSessionMessage } from "@codecast/messages/machineMessages";
import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { asUser } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import {
  boot,
  leaseMs,
  machine,
  start,
} from "../test-helpers/run-lease.testkit";
import {
  destinationBoot,
  destinationDevice as device,
  moveActivationFixture as fixture,
} from "../test-helpers/move-activation.testkit";
import { EXECUTION_PROTOCOL_CAPABILITIES } from "./executionBindings";
import { registerFixtureBoot } from "../test-helpers/execution-boot.testkit";
import { api, internal } from "./_generated/api";

beforeEach(() => {
  jest.useFakeTimers({ now: start });
});

afterEach(() => {
  jest.useRealTimers();
});

test("only the recorded destination device, runner and registered boot can prepare the successor", async () => {
  const f = await fixture();
  const move = await f.record();
  for (const bearer of [f.wrongDevice, f.wrongRunner, f.unbound])
    await expect(move.prepare({ bearer })).rejects.toThrow();
  await expect(move.prepare({ move_id: "wrong move" })).rejects.toThrow(
    "move record",
  );
  await expect(
    move.prepare({ daemon_boot_id: "unregistered" }),
  ).rejects.toThrow("not registered");
  expect((await f.read()).destination).toBeNull();
  expect(await move.prepare()).toEqual({ epoch: 2 });
  expect(await move.prepare()).toEqual({ epoch: 2 });
  const state = await f.read();
  expect(state.destination).toMatchObject({
    epoch: 2,
    owner_user_id: f.destination,
    owner_device_id: device,
    daemon_boot_id: destinationBoot,
    move_id: move.address.move_id,
    state: "requested",
  });
  expect(state.head).toMatchObject({
    owner_user_id: f.owner,
    current_epoch: 1,
    pending_epoch: 2,
    admission_epoch: 2,
  });
  expect(state.conversation?.user_id).toBe(f.owner);
});

test("expiry and ordinary release do not prove a stop, but a confirmed new source boot does", async () => {
  const f = await fixture();
  const token = await f.lease();
  const move = await f.record();
  await move.prepare();
  expect(
    await f.t.mutation(internal.edgeRunLease.release, f.requestFence(token)),
  ).toMatchObject({ status: "released" });
  await expect(move.begin()).rejects.toThrow("source runtime");
  jest.setSystemTime(start + leaseMs + 1);
  await expect(move.begin()).rejects.toThrow("source runtime");
  await expect(move.stop(token)).rejects.toThrow("released or expired");
  await f.register(f.sourceBearer, machine, "replacement-source");
  await expect(move.begin()).rejects.toThrow("source runtime");
  await expect(
    move.replacement("replacement-source", f.bearer),
  ).rejects.toThrow("source device");
  await expect(move.replacement(boot)).rejects.toThrow("newly registered boot");
  await move.replacement("replacement-source");
  expect(await move.begin()).toMatchObject({ state: "claimed" });
});

test("killing an owned conversation during a device move queues its source worktree retirement", async () => {
  const f = await fixture();
  const move = await f.record();
  await f.t.run(async ({ db }) => {
    const binding = await db.get(f.binding);
    await db.patch(f.binding, {
      isolation: { isolated: true, worktree_name: "move-source" },
      required_capabilities: [
        ...binding!.required_capabilities,
        STEER_BATON_CAPABILITY,
      ],
    });
  });
  await asUser(f.t, f.owner).mutation(api.sessionRestart.killSession, {
    conversation_id: f.conversation,
    mark_completed: true,
  });
  expect((await f.read()).head?.device_move).toBeUndefined();
  await f.t.run(async ({ db }) => {
    expect(await db.get(f.conversation)).toMatchObject({
      execution_stopped: true,
    });
    expect(await db.query("pending_worktree_retirements").collect()).toEqual([
      expect.objectContaining({
        owner_user_id: f.owner,
        owner_device_id: machine,
        conversation_id: f.conversation,
        worktree_path: "/fixture/.codecast/worktrees/move-source",
        epoch: 1,
      }),
    ]);
    expect(await db.query("daemon_commands").collect()).toEqual([]);
  });
});

test("a destination finishing startup after an owned stop receives a clean stop refusal", async () => {
  const f = await fixture();
  const token = await f.lease();
  const move = await f.record();
  await move.prepare();
  await move.stop(token);
  expect(await move.begin()).toMatchObject({ state: "claimed" });
  expect((await f.read()).destination?.state).toBe("starting");
  await f.t.run(async ({ db }) => {
    const binding = (await db.get(f.binding))!;
    await db.patch(f.binding, {
      required_capabilities: [
        ...binding.required_capabilities,
        STEER_BATON_CAPABILITY,
      ],
    });
  });
  await asUser(f.t, f.owner).mutation(api.sessionRestart.killSession, {
    conversation_id: f.conversation,
    mark_completed: true,
  });

  expect(await move.ready()).toEqual({
    accepted: false,
    reason: "conversation-stopped",
  });
  expect((await f.read()).destination).toMatchObject({ state: "quarantined" });
  expect((await f.read()).head?.device_move?.phase).toBe("aborting");
  await f.t.finishAllScheduledFunctions(() => jest.runOnlyPendingTimers());
  expect((await f.read()).head).toMatchObject({
    current_epoch: 1,
    admission_epoch: 1,
  });
});

test("an expired but unreleased source lease cannot confirm a stop", async () => {
  const f = await fixture();
  const token = await f.lease();
  const move = await f.record();
  await move.prepare();
  jest.setSystemTime(start + leaseMs + 1);
  await expect(move.stop(token)).rejects.toThrow("released or expired");
  await expect(move.begin()).rejects.toThrow("source runtime");
});

test.each(["ready", "failed", "ambiguous", "dispose"] as const)(
  "move %s requires the exact destination credential, move, and boot",
  async (route) => {
    const f = await fixture();
    const token = await f.lease();
    const move = await f.record();
    await move.prepare();
    await expect(move.stop("wrong token")).rejects.toThrow("recorded lease");
    await expect(move.stop(token, { bearer: f.bearer })).rejects.toThrow(
      "source device",
    );
    await move.stop(token);
    expect(await move.begin()).toMatchObject({ state: "claimed" });
    const publish = move[route];
    for (const api_token of [f.unbound, f.wrongDevice, f.wrongRunner])
      await expect(publish({ api_token })).rejects.toThrow();
    await expect(publish({ move_id: "wrong move" })).rejects.toThrow(
      "move record",
    );
    await expect(publish({ daemon_boot_id: "wrong boot" })).rejects.toThrow(
      "exact move binding",
    );
    expect((await f.read()).destination?.state).toBe("starting");
    if (route === "dispose")
      expect(await move.dispose()).toEqual({ state: "stopped" });
    else expect(await move[route]()).toMatchObject({ accepted: true });
  },
);

test.each(["stopped", "killed"] as const)(
  "a ready destination cannot activate directly in the %s case",
  async (reason) => {
    const f = await fixture();
    const token = await f.lease();
    const move = await f.record();
    await move.prepare();
    await move.stop(token);
    await move.begin();
    await move.ready();
    expect(await move.retarget()).toMatchObject({ done: true });
    await f.t.run(({ db }) =>
      db.patch(
        f.conversation,
        reason === "stopped"
          ? { execution_stopped: true }
          : { inbox_killed_at: Date.now() },
      ),
    );
    await expect(move.activate()).rejects.toThrow(
      "The stopped session cannot move",
    );
    expect((await f.read()).head?.current_epoch).toBe(1);
  },
);

test("a replaced destination boot cannot activate or register again", async () => {
  const f = await fixture();
  const token = await f.lease();
  const move = await f.record();
  await move.prepare();
  await move.stop(token);
  await move.begin();
  await move.ready();
  expect(await move.retarget()).toMatchObject({ done: true });
  await f.register(f.bearer, device, "replaced-destination-boot");
  await expect(move.activate()).rejects.toThrow(
    "destination daemon is offline",
  );
  await expect(f.register(f.bearer, device, destinationBoot)).rejects.toThrow(
    "stale_boot",
  );
});

test("retargeting changes at most 100 old rows per call and activates the new runner together with its queue and event run", async () => {
  const f = await fixture();
  const token = await f.lease();
  const trigger = await f.t.run(async ({ db }) => {
    const cursor = await db.query("run_event_cursors").first();
    if (cursor) await db.patch(cursor._id, { last_event_seq: 7 });
    for (let seq = 2; seq <= 121; seq++) {
      await db.insert("pending_messages", {
        conversation_id: f.conversation,
        from_user_id: f.owner,
        owner_user_id: f.owner,
        status: "pending",
        created_at: start,
        retry_count: 0,
        content: "queued",
        client_id: "send-" + seq,
        delivery_id: "send-" + seq,
        delivery_protocol_version: 1,
        conversation_sequence: seq,
        execution_epoch: 1,
        delivery_status: "pending",
      });
    }
    await db.patch(f.head, { next_conversation_sequence: 122 });
    const role = await db.insert("org_roles", {
      short_id: "or-move",
      scope_type: "user",
      scope_user_id: f.owner,
      host_user_id: f.owner,
      name: "Mover",
      handle: "mover",
      scope: { project_ids: [], plan_ids: [] },
      reports_to: { kind: "user", user_id: f.owner },
      status: "active",
      created_by: f.owner,
      created_at: start,
      updated_at: start,
    });
    const anchor = await db.insert("anchors", {
      scope_type: "user",
      scope_user_id: f.owner,
      bot_user_id: f.owner,
      host_user_id: f.owner,
      conversation_id: f.conversation,
      name: "Mover",
      status: "active",
      org_role_id: role,
      created_at: start,
    });
    await db.patch(role, { anchor_id: anchor });
    return db.insert("agent_tasks", {
      user_id: f.owner,
      role_id: role,
      originating_conversation_id: f.conversation,
      title: "Role schedule",
      prompt: "Check",
      schedule_type: "once",
      mode: "propose",
      status: "scheduled",
      retry_count: 0,
      run_count: 0,
      created_at: start,
    });
  });
  const move = await f.record();
  await move.prepare();
  expect(await f.send("move-staged-send")).toMatchObject({
    status: "acknowledged",
  });
  const initial = await f.queued();
  expect(initial.at(-1)).toMatchObject({
    execution_epoch: 2,
    owner_user_id: f.destination,
    conversation_sequence: 122,
  });
  await expect(move.retarget(f.sourceBearer)).rejects.toThrow(
    "destination device",
  );
  expect(await move.retarget()).toEqual({ moved: 100, done: false });
  expect(
    (await f.queued()).filter((row) => row.execution_epoch === 1),
  ).toHaveLength(21);
  await expect(move.activate()).rejects.toThrow("must be ready");
  await move.stop(token);
  await expect(move.abort()).rejects.toThrow("stopped source");
  await move.begin();
  await move.ready();
  await expect(move.activate()).rejects.toThrow("still needs retargeting");
  expect(await move.retarget()).toEqual({ moved: 21, done: true });
  const before = await f.read();
  expect(before.conversation?.user_id).toBe(f.owner);
  expect(before.cursors.map((row) => row.owner_user_id)).toEqual([f.owner]);
  expect(await f.t.run(({ db }) => db.get(trigger))).toMatchObject({
    user_id: f.owner,
  });
  await expect(move.activate(f.wrongRunner)).rejects.toThrow(
    "destination device",
  );
  await expect(move.activate(f.bearer, "wrong runtime")).rejects.toThrow(
    "must be ready",
  );
  const candidate = before.destination!;
  await f.t.run(({ db }) => db.patch(candidate._id, { state: "quarantined" }));
  await expect(move.activate()).rejects.toThrow("must be ready");
  await f.t.run(({ db }) => db.patch(candidate._id, { state: "ready" }));

  expect(await move.activate()).toEqual({ epoch: 2 });
  const after = await f.read();
  expect(after.head).toMatchObject({
    owner_user_id: f.destination,
    current_epoch: 2,
    admission_epoch: 2,
  });
  expect(after.head?.device_move).toBeUndefined();
  expect(after.conversation).toMatchObject({
    user_id: f.destination,
    author_user_id: f.owner,
    owner_device_id: device,
  });
  expect(after.source?.state).toBe("stopped");
  expect(after.cursors).toMatchObject([
    { owner_user_id: f.owner, last_event_seq: 7 },
    { owner_user_id: f.destination, run: 2, last_event_seq: 7 },
  ]);
  expect(after.projections.at(-1)).toMatchObject({
    owner_user_id: f.destination,
    run: 2,
  });
  expect(await f.t.run(({ db }) => db.get(trigger))).toMatchObject({
    user_id: f.destination,
  });
  expect(await f.queued()).toEqual(
    initial.map((row) => ({
      ...row,
      owner_user_id: f.destination,
      execution_epoch: 2,
    })),
  );
  expect(await f.claim("source-after-activation")).toMatchObject({
    status: "stale",
  });
  expect(
    await f.claim("destination-lease", {
      bearer: f.bearer,
      machine: device,
      boot: destinationBoot,
    }),
  ).toMatchObject({ status: "granted", run: 2 });
});

test("product sends replay from staged and historical epoch ownership", async () => {
  const f = await fixture();
  const staged = "move-staged-replay";
  await f.t.run(async ({ db }) => {
    await db.patch(f.conversation, { owner_user_id: f.owner });
    await db.patch(f.message, {
      content: "staged message",
      status: "delivered",
      delivery_status: "delivered",
    });
  });
  const token = await f.lease();
  const move = await f.record();
  await move.prepare();
  expect(await f.send(staged)).toMatchObject({ status: "acknowledged" });
  const withoutReceipt = () =>
    f.t.run(async ({ db }) => {
      const receipt = await db
        .query("local_command_receipts")
        .withIndex("by_principal_command", (q) =>
          q.eq("principal_id", f.owner).eq("command_id", staged),
        )
        .unique();
      if (!receipt) throw new Error("Expected a send receipt");
      await db.delete(receipt._id);
    });
  const before = await f.queued();
  expect(before.at(-1)).toMatchObject({
    execution_epoch: 2,
    owner_user_id: f.destination,
  });
  await withoutReceipt();
  expect(await f.send(staged)).toMatchObject({ status: "acknowledged" });
  expect(await f.queued()).toEqual(before);

  await move.stop(token);
  await move.begin();
  await move.ready();
  await move.activate();
  expect((await f.read()).conversation?.user_id).toBe(f.destination);
  await withoutReceipt();
  expect(await f.send(staged)).toMatchObject({ status: "acknowledged" });
  expect(await f.send("delivery")).toMatchObject({ status: "acknowledged" });
  expect(await f.queued()).toEqual(before);
});

test("abort pauses sends, restores staged rows, and requires a fresh source lease", async () => {
  const f = await fixture();
  const token = await f.lease();
  const move = await f.record();
  await move.prepare();
  expect(await move.retarget()).toEqual({ moved: 1, done: true });
  await f.send("before-abort");
  const staged = await f.queued();
  expect(staged.map((message) => message.execution_epoch)).toEqual([2, 2]);
  await expect(move.abort(f.bearer)).rejects.toThrow("source device");
  expect(await move.abort()).toEqual({ done: false });
  await expect(f.send("paused-send")).rejects.toThrow(
    "fenced by a device move",
  );
  await expect(move.retarget()).rejects.toThrow("source device");
  expect(await move.retarget(f.sourceBearer)).toEqual({ moved: 2, done: true });
  const state = await f.read();
  expect(state.head).toMatchObject({
    owner_user_id: f.owner,
    current_epoch: 1,
    admission_epoch: 1,
  });
  expect(state.destination).toBeNull();
  expect(state.head?.device_move).toBeUndefined();
  expect(await f.queued()).toEqual(
    staged.map((row) => ({
      ...row,
      owner_user_id: f.owner,
      execution_epoch: 1,
    })),
  );
  expect(await f.claim("before-move")).toMatchObject({ status: "stale" });
  expect(
    await f.t.mutation(internal.edgeRunLease.renew, f.requestFence(token)),
  ).toMatchObject({ status: "stale" });
  await expect(f.deliver()).rejects.toThrow("STALE_RUN_LEASE");
  const renewed = await f.claim("source-new-claim");
  expect(renewed).toMatchObject({ status: "granted", run: 1 });
  if (renewed.status !== "granted")
    throw new Error("Expected a new source lease");
  expect(renewed.fencing_token).not.toBe(token);
  expect(await f.deliver(renewed.fencing_token)).toMatchObject({
    state: "claimed",
  });
});

test("aborting a move that had no source claim still requires a lease before delivery", async () => {
  const f = await fixture();
  const move = await f.record();
  expect(await move.abort()).toEqual({ done: true });
  await expect(f.deliver()).rejects.toThrow("STALE_RUN_LEASE");
});

test("staged queue ownership grants the destination no reader or echo authority before activation", async () => {
  const f = await fixture();
  const third = await f.t.run(async ({ db }) => {
    const rows = fixtureRows(db, "fenced move queue authority");
    const third = await rows.user();
    await db.patch(f.message, {
      from_user_id: third,
      content: formatSessionMessage("sender", "waiting for the move"),
    });
    return { writer: await rows.conversation(f.destination) };
  });
  const token = await f.lease();
  const move = await f.record();
  await move.prepare();
  await move.retarget();
  const status = (user: typeof f.owner) =>
    asUser(f.t, user).query(api.pendingMessages.getMessageStatus, {
      message_id: f.message,
    });
  const links = () =>
    asUser(f.t, f.destination).query(api.sessionThreads.listSessionThreads, {});
  expect(await status(f.owner)).toMatchObject({ status: "pending" });
  await expect(status(f.destination)).rejects.toThrow("Unauthorized");
  expect((await links()).links).toEqual([]);

  await asUser(f.t, f.destination).mutation(api.messages.addMessages, {
    conversation_id: third.writer,
    echo_ids: true,
    messages: [
      {
        role: "user",
        content: "unrelated echo",
        message_uuid: "other-echo",
        delivery_ids: [f.message],
      },
    ],
  });
  expect((await f.read()).message?.echo_message_id).toBeUndefined();
  await move.stop(token);
  await move.begin();
  await move.ready();
  await move.activate();
  await expect(status(f.owner)).rejects.toThrow("Unauthorized");
  expect(await status(f.destination)).toMatchObject({ status: "pending" });
  expect((await links()).links).toMatchObject([{ _id: f.message }]);
});

test("abort refuses a started destination and accepts an exact pre-effect disposal", async () => {
  const f = await fixture();
  await f.lease();
  const move = await f.record();
  await move.prepare();
  jest.setSystemTime(start + 1);
  await f.register(f.sourceBearer, machine, "source-next-boot");
  await move.replacement("source-next-boot");
  await move.begin();
  await expect(move.abort()).rejects.toThrow("must be disposed");
  await move.dispose();
  expect(await move.abort()).toEqual({ done: false });
  expect(await move.retarget(f.sourceBearer)).toEqual({ moved: 0, done: true });
  expect(await f.claim("old-boot-new-claim")).toMatchObject({
    status: "stale",
  });
});

test("activation rechecks boot proof if the source registers another boot", async () => {
  const f = await fixture();
  const move = await f.record();
  await move.prepare();
  jest.setSystemTime(start + 1);
  await f.register(f.sourceBearer, machine, "source-next-boot");
  await move.replacement("source-next-boot");
  await move.begin();
  await move.ready();
  await move.retarget();
  jest.setSystemTime(start + 2);
  await f.register(f.sourceBearer, machine, "source-later-boot");
  await expect(move.activate()).rejects.toThrow("source runtime");
  await move.replacement("source-later-boot");
  expect(await move.activate()).toEqual({ epoch: 2 });
  expect((await f.read()).source?.state).toBe("quarantined");
});

test("a recorded step-one move can acquire its identity without resetting settlement", async () => {
  const f = await fixture();
  await f.record();
  const prior = (await f.read()).head!.device_move!;
  await f.t.run(({ db }) =>
    db.patch(f.head, {
      device_move: { ...prior, move_id: undefined, recorded_at: undefined },
    }),
  );
  jest.setSystemTime(start + 1);
  const upgraded = await f.record();
  expect((await f.read()).head?.device_move).toEqual({
    ...prior,
    move_id: upgraded.address.move_id,
    recorded_at: start + 1,
  });
  expect((await f.record()).address.move_id).toBe(upgraded.address.move_id);
  expect(await upgraded.prepare()).toEqual({ epoch: 2 });
});

test("a reconciled replacement daemon can prove an owned parked move source", async () => {
  const f = await fixture();
  const registerSource = (bootId: string) =>
    registerFixtureBoot(f.t, {
      api_token: f.sourceBearer,
      owner_device_id: machine,
      daemon_boot_id: bootId,
      owned_agents: ["codex"],
    });
  await registerSource(boot);
  await f.t.run(async ({ db }) => {
    const binding = (await db.get(f.binding))!;
    await db.patch(f.binding, {
      required_capabilities: [
        ...binding.required_capabilities,
        STEER_BATON_CAPABILITY,
      ],
    });
  });
  const move = await f.record();
  const nextBoot = "reconciled-source-boot";
  const stop = {
    ...move.sourceAddress,
    run: 1,
    daemon_boot_id: nextBoot,
    parked: true,
  } as const;
  await expect(
    f.t.mutation(internal.edgeRunLease.confirmMoveSourceStop, stop),
  ).rejects.toThrow("reconciled boot");
  await registerSource(nextBoot);
  const { work } = await f.t.query(api.executionBindings.listExecutionWork, {
    api_token: f.sourceBearer,
    owner_device_id: machine,
    daemon_boot_id: nextBoot,
    protocol_version: 1,
    capabilities: [...EXECUTION_PROTOCOL_CAPABILITIES, STEER_BATON_CAPABILITY],
  });
  expect(work[0]?.moveSource).toEqual({
    moveId: move.address.move_id,
    epoch: 1,
  });
  expect(
    await f.t.mutation(internal.edgeRunLease.confirmMoveSourceStop, stop),
  ).toEqual("recorded");
  expect((await f.read()).head?.device_move?.source_stopped_at).toBe(start);
});

test("activation rechecks the destination machine before changing the source fence", async () => {
  const f = await fixture();
  const token = await f.lease();
  const move = await f.record();
  await move.prepare();
  await move.stop(token);
  await move.begin();
  await move.ready();
  await move.retarget();
  await f.t.run(async ({ db }) => {
    const rows = fixtureRows(db, "destination filled during move");
    for (const owner of [f.owner, f.destination]) {
      await rows.conversation(owner, {
        owner_device_id: device,
        live_device_id: device,
      });
    }
  });
  const before = await f.read();
  await expect(move.activate()).rejects.toThrow(
    "SESSION_NESTING_MACHINE_LIMIT",
  );
  expect(await f.read()).toEqual(before);
});

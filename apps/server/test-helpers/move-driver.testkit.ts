import {
  fixtureExecutionWork,
  registerFixtureBoot,
} from "./execution-boot.testkit";
import { expect, jest } from "bun:test";
import { presentToken } from "@platform/auth/tokenFormat";
import { asUser } from "./database.testkit";
import { fixtureRows } from "./rows.testkit";
import { setupRunLease, start } from "./run-lease.testkit";
import { api } from "../convex/_generated/api";
import { EXECUTION_PROTOCOL_CAPABILITIES } from "../convex/executionBindings";

export const device = "driver-target";
export const targetBoot = "target-boot";
export const capabilities = [...EXECUTION_PROTOCOL_CAPABILITIES];

export async function moveDriverFixture(register = true, crossAccount = true) {
  const f = await setupRunLease({ documentsRead: 230 });
  const runner = await f.t.run(async ({ db }) => {
    const rows = fixtureRows(db, "move driver target");
    const runner = crossAccount ? await rows.user() : f.owner;
    await rows.device(runner, {
      device_id: device,
      label: "Studio",
      last_seen: start,
    });
    if (crossAccount) {
      const team = await rows.team();
      await rows.membership(f.owner, team);
      await rows.membership(runner, team);
      await db.insert("device_shares", {
        user_id: runner,
        team_id: team,
        device_id: device,
        shared_at: start,
      });
    }
    const id = await rows.token(runner, "move-driver-token");
    await db.patch(id, { device_id: device });
    return runner;
  });
  const bearer = presentToken("move-driver-token", device);
  const registerTarget = (daemonBoot = targetBoot) =>
    registerFixtureBoot(f.t, {
      api_token: bearer,
      owner_device_id: device,
      daemon_boot_id: daemonBoot,
    });
  if (register) await registerTarget();
  const owner = asUser(f.t, f.owner);
  const target = {
    conversation_id: f.conversation,
    expected_source_epoch: 1,
    destination_device_id: device,
  };
  const force = (
    destination = device,
    retry?: { move_id: string; revision: number },
  ) =>
    owner.mutation(api.edgeRunLease.forceMove, {
      ...target,
      destination_device_id: destination,
      acknowledge_source_may_still_run: true,
      retry_failed_move: retry,
    });
  const readHead = () => f.t.run(({ db }) => db.get(f.head));
  const next = (viewer = f.owner) =>
    asUser(f.t, viewer).query(api.edgeRunLease.forcedMoveOptions, {
      conversation_id: f.conversation,
    });
  const pulse = async (time = 0) => {
    jest.advanceTimersByTime(time);
    await f.t.finishInProgressScheduledFunctions();
  };
  const nextBinding = (epoch = 2) =>
    f.t.run(({ db }) =>
      db
        .query("execution_bindings")
        .withIndex("by_conversation_epoch", (q) =>
          q.eq("conversation_id", f.conversation).eq("epoch", epoch),
        )
        .unique(),
    );

  const queuePage = (cursor: string | null) =>
    f.t.run(({ db }) =>
      db
        .query("pending_messages")
        .withIndex("by_conversation_sequence", (q) =>
          q.eq("conversation_id", f.conversation),
        )
        .paginate({ cursor, numItems: 100 }),
    );
  const queue = async () => {
    let page = await queuePage(null);
    const rows = [...page.page];
    while (!page.isDone) {
      page = await queuePage(page.continueCursor);
      rows.push(...page.page);
    }
    return rows;
  };
  const announceReady = async (
    destination = device,
    token = bearer,
    epoch = 2,
    daemonBoot = targetBoot,
  ) => {
    const auth = {
      owner_device_id: destination,
      daemon_boot_id: daemonBoot,
      api_token: token,
      protocol_version: 1,
    };
    const work = await fixtureExecutionWork(f.t, {
      ...auth,
      capabilities,
    });
    expect(work).toMatchObject([
      {
        conversationId: f.conversation,
        currentEpoch: 1,
        pendingEpoch: epoch,
        bindings: [{ state: "requested", request: { target: { epoch } } }],
      },
    ]);
    const address = { ...auth, conversation_id: f.conversation, epoch };
    const claim = await f.t.mutation(
      api.executionBindings.claimExecutionStart,
      {
        ...address,
        proposed_operation_id: "target-operation",
        configuration_revision: 2,
        required_capabilities: capabilities,
      },
    );
    expect(claim).toMatchObject({ operationId: "target-operation" });
    expect(
      await f.t.mutation(api.executionBindings.publishReadyBinding, {
        ...address,
        operation_id: "target-operation",
        requested_agent: "codex",
        actual_agent: "codex",
        transport: "app-server",
        handle: "target-handle",
        runtime_id: "target-runtime",
        applied_configuration_revision: 2,
        capabilities,
      }),
    ).toMatchObject({ accepted: true });
  };
  return {
    ...f,
    ownerClient: owner,
    targetToken: bearer,
    runner,
    target,
    force,
    readHead,
    next,
    pulse,
    nextBinding,
    announceReady,
    registerTarget,
    queue,
  };
}

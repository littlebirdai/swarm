import { registerFixtureBoot } from "./execution-boot.testkit";
import { presentToken } from "@platform/auth/tokenFormat";
import { asUser } from "./database.testkit";
import { filesCopied } from "./move-files.testkit";
import { fixtureRows } from "./rows.testkit";
import { boot, setupRunLease, start } from "./run-lease.testkit";
import { api, internal } from "../convex/_generated/api";
import { EXECUTION_PROTOCOL_CAPABILITIES } from "../convex/executionBindings";

export const destinationDevice = "move-destination";
export const destinationBoot = "destination-boot";
const destinationRuntime = "destination-runtime";
const operation = "destination-operation";

export async function moveActivationFixture() {
  const f = await setupRunLease();
  const secret = "destination-token";
  const wrongDeviceSecret = "destination-other-destinationDevice";
  const wrongRunnerSecret = "other-runner-destination";
  const unbound = "destination-unbound";
  const destination = await f.t.run(async ({ db }) => {
    const rows = fixtureRows(db, "move destination credentials");
    const destination = await rows.user();
    await rows.device(destination, {
      device_id: destinationDevice,
      last_seen: start,
    });
    for (const [owner, token, targetDevice] of [
      [destination, secret, destinationDevice],
      [destination, wrongDeviceSecret, "other"],
      [f.owner, wrongRunnerSecret, destinationDevice],
    ] as const) {
      const id = await rows.token(owner, token);
      await db.patch(id, { device_id: targetDevice });
    }
    await rows.token(destination, unbound);
    return destination;
  });
  const bearer = presentToken(secret, destinationDevice);
  const register = (
    api_token: string,
    owner_device_id: string,
    daemon_boot_id: string,
  ) =>
    registerFixtureBoot(f.t, {
      api_token,
      owner_device_id,
      daemon_boot_id,
    });
  await register(bearer, destinationDevice, destinationBoot);
  const record = async () => {
    await f.t.mutation(internal.edgeRunLease.recordMove, {
      conversation_id: f.conversation,
      destination_device_id: destinationDevice,
      destination_runner_id: destination,
      expected_source_epoch: 1,
    });
    const head = await f.t.run(({ db }) => db.get(f.head));
    if (!head?.device_move?.move_id) throw new Error("Expected a move record");
    const address = {
      conversation_id: f.conversation,
      move_id: head.device_move.move_id,
    };
    const sourceAddress = { ...address, bearer: f.bearer };
    const targetAddress = { ...address, bearer };
    const authorize = {
      ...address,
      api_token: bearer,
      epoch: 2,
      owner_device_id: destinationDevice,
      daemon_boot_id: destinationBoot,
    };
    const startArgs = {
      ...authorize,
      configuration_revision: 2,
      protocol_version: 1,
      proposed_operation_id: operation,
      required_capabilities: [...EXECUTION_PROTOCOL_CAPABILITIES],
    };
    const readyArgs = {
      ...authorize,
      requested_agent: "codex" as const,
      actual_agent: "codex" as const,
      transport: "app-server" as const,
      handle: "destination-handle",
      runtime_id: destinationRuntime,
      operation_id: operation,
      applied_configuration_revision: 2,
      protocol_version: 1,
      capabilities: [...EXECUTION_PROTOCOL_CAPABILITIES],
    };
    const outcomeArgs = {
      ...authorize,
      configuration_revision: 2,
      operation_id: operation,
      failure_code: "fixture",
      failure_message: "provider reply was lost",
    };
    const disposeArgs = {
      ...authorize,
      expected_state: "starting" as const,
      configuration_revision: 2,
      operation_id: operation,
      inspection: "proven-no-effect" as const,
      evidence: "provider confirmed no start",
    };

    return {
      address,
      sourceAddress,
      targetAddress,
      prepare: (
        overrides: Partial<
          typeof targetAddress & { daemon_boot_id: string }
        > = {},
      ) =>
        filesCopied(f.t, f.conversation).then(() =>
          f.t.mutation(internal.edgeRunLease.prepareMove, {
            ...targetAddress,
            daemon_boot_id: destinationBoot,
            ...overrides,
          }),
        ),
      begin: (overrides: Partial<typeof startArgs> = {}) =>
        f.t.mutation(api.executionBindings.claimExecutionStart, {
          ...startArgs,
          ...overrides,
        }),
      ready: (overrides: Partial<typeof readyArgs> = {}) =>
        f.t.mutation(api.executionBindings.publishReadyBinding, {
          ...readyArgs,
          ...overrides,
        }),
      failed: (overrides: Partial<typeof outcomeArgs> = {}) =>
        f.t.mutation(api.executionBindings.publishStartFailedBeforeEffect, {
          ...outcomeArgs,
          ...overrides,
        }),
      ambiguous: (overrides: Partial<typeof outcomeArgs> = {}) =>
        f.t.mutation(api.executionBindings.publishStartAmbiguous, {
          ...outcomeArgs,
          ...overrides,
        }),
      dispose: (overrides: Partial<typeof disposeArgs> = {}) =>
        f.t.mutation(api.executionBindings.disposePreReadyBinding, {
          ...disposeArgs,
          ...overrides,
        }),
      stop: (
        fencing_token: string,
        overrides: Partial<typeof sourceAddress & { runtime_id: string }> = {},
      ) =>
        f.t.mutation(internal.edgeRunLease.confirmMoveSourceStop, {
          ...sourceAddress,
          run: 1,
          daemon_boot_id: boot,
          runtime_id: "runtime",
          fencing_token,
          ...overrides,
        }),
      replacement: (daemon_boot_id: string, bearer = f.bearer) =>
        f.t.mutation(internal.edgeRunLease.confirmMoveSourceReplacementBoot, {
          ...sourceAddress,
          daemon_boot_id,
          bearer,
        }),
      retarget: (bearer = targetAddress.bearer) =>
        f.t.mutation(internal.edgeRunLease.retargetMove, {
          ...targetAddress,
          bearer,
        }),
      abort: (bearer = sourceAddress.bearer) =>
        f.t.mutation(internal.edgeRunLease.abortMove, {
          ...sourceAddress,
          bearer,
        }),
      activate: (
        bearer = targetAddress.bearer,
        runtime_id = destinationRuntime,
      ) =>
        f.t.mutation(internal.edgeRunLease.activateMove, {
          ...targetAddress,
          bearer,
          runtime_id,
          daemon_boot_id: destinationBoot,
          operation_id: operation,
        }),
    };
  };

  const lease = async () => {
    const result = await f.claim("before-move");
    if (result.status !== "granted") throw new Error("Expected a source lease");
    return result.fencing_token;
  };
  const read = () =>
    f.t.run(async ({ db }) => ({
      head: await db.get(f.head),
      conversation: await db.get(f.conversation),
      source: await db.get(f.binding),
      destination: await db
        .query("execution_bindings")
        .withIndex("by_conversation_epoch", (q) =>
          q.eq("conversation_id", f.conversation).eq("epoch", 2),
        )
        .unique(),
      message: await db.get(f.message),
      cursors: await db.query("run_event_cursors").collect(),
      projections: await db.query("run_turn_projections").collect(),
    }));
  const send = (client_id: string) =>
    asUser(f.t, f.owner).mutation(api.pendingMessages.sendMessageV2, {
      conversation_id: f.conversation,
      command_id: client_id,
      client_id,
      content: "staged message",
    });
  const queued = () =>
    f.t.run(({ db }) =>
      db
        .query("pending_messages")
        .withIndex("by_conversation_sequence", (q) =>
          q.eq("conversation_id", f.conversation),
        )
        .collect(),
    );

  return {
    ...f,
    bearer,
    sourceBearer: f.bearer,
    destination,
    record,
    lease,
    read,
    send,
    queued,
    register,
    unbound,
    wrongDevice: presentToken(wrongDeviceSecret, "other"),
    wrongRunner: presentToken(wrongRunnerSecret, destinationDevice),
  };
}

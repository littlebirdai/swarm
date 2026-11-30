import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { OWNED_RUNTIMES } from "@codecast/agent-clients/executionBinding";
import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import traces from "../../../tests/models/fixtures/ownedsessionlifecycle-traces.json";
import { modelOnlyActions } from "../../../tests/models/trace-cases";
import { asUser } from "../test-helpers/database.testkit";
import {
  boot,
  leaseMs,
  machine,
  setupRunLease,
  start,
} from "../test-helpers/run-lease.testkit";
import { api, internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { EXECUTION_PROTOCOL_CAPABILITIES } from "./executionBindings";
import { sessionStartOf, syncSessionStart } from "./lib/sessionStarts";

type ModelState = Record<string, unknown>;
type Trace = {
  initial: ModelState;
  steps: { action: string; state: ModelState }[];
};
type Fixture = Awaited<ReturnType<typeof setupRunLease>>;

const ownedHandle =
  OWNED_RUNTIMES.codex.checkpointPrefix +
  JSON.stringify({
    threadId: "thr_owned_replay",
    sandbox: "read-only",
    approvalPolicy: "on-request",
  });
const caps = [...EXECUTION_PROTOCOL_CAPABILITIES, STEER_BATON_CAPABILITY];
const modelOnly = new Set<string>(modelOnlyActions.OwnedSessionLifecycle);

const skipped: Record<string, string> = {
  "device-move":
    "CompleteMove needs a second device that copies files and claims the next epoch",
};
const gaps = new Set<string>([
  "startup-kill-clean-stop",
  "ambiguous-start-recovers-with-proof",
  "orphan-needs-forced-repair",
  "disposed-binding-recovers",
  "legacy-writer-respawns",
]);

let now = start;
beforeEach(() => {
  now = start;
  setSystemTime(new Date(now));
});
afterEach(() => {
  setSystemTime();
});

function advance(ms: number) {
  now += ms;
  setSystemTime(new Date(now));
}

async function setupRequestedSession() {
  const f = await setupRunLease();
  await f.t.mutation(api.executionBindings.registerExecutionDaemonBoot, {
    owner_device_id: machine,
    daemon_boot_id: boot,
    api_token: f.bearer,
    owned_agents: ["codex"],
  });
  await f.t.run(async ({ db }) => {
    const binding = (await db.get(f.binding))!;
    await db.delete(f.message);
    await db.patch(f.conversation, { has_pending_messages: false });
    await db.patch(f.head, { next_conversation_sequence: 1 });
    await db.patch(f.binding, {
      state: "requested",
      actual_agent: undefined,
      runtime_id: undefined,
      handle: undefined,
      operation_id: undefined,
      applied_configuration_revision: undefined,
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

function bindingState(binding: Doc<"execution_bindings"> | null) {
  if (!binding) return "none";
  if (binding.state === "start-failed-before-effect")
    return binding.failure_retryable === true
      ? "failed-retryable"
      : "failed-final";
  return binding.state;
}

function messageState(row: Doc<"pending_messages"> | undefined) {
  if (!row) return "none";
  if (row.status === "cancelled") return "cancelled";
  switch (row.delivery_status) {
    case "claimed":
    case "delivery-started":
      return "inflight";
    case "cancelled-by-supersession":
    case "rejected":
      return "cancelled";
    default:
      return row.delivery_status ?? "none";
  }
}

function project(f: Fixture) {
  return f.t.run(async ({ db }) => {
    const card = await sessionStartOf(db, f.conversation);
    const head = (await db.get(f.head))!;
    const binding = await db
      .query("execution_bindings")
      .withIndex("by_conversation_epoch", (q) =>
        q.eq("conversation_id", f.conversation).eq("epoch", head.current_epoch),
      )
      .unique();
    const leases = binding
      ? (await db.query("run_leases").collect()).filter(
          (lease) =>
            lease.binding_id === binding._id &&
            lease.released_at === undefined &&
            lease.expires_at > Date.now(),
        )
      : [];
    const message = (
      await db
        .query("pending_messages")
        .withIndex("by_conversation_id", (q) =>
          q.eq("conversation_id", f.conversation),
        )
        .collect()
    ).at(-1);
    const msg = messageState(message);
    return {
      conv: card?.execution_stopped ? "stopped" : "active",
      epoch: head.current_epoch,
      admission: head.admission_epoch,
      bstate: bindingState(binding),
      leaseHolder: leases.length > 0 ? "pilot" : "none",
      msg,
      ...(msg === "none" ? {} : { msgEpoch: message?.execution_epoch }),
    };
  });
}

function expected(model: ModelState) {
  return {
    conv: model.conv,
    epoch: model.epoch,
    admission: model.admission,
    bstate: model.bstate,
    leaseHolder: model.leaseHolder === "none" ? "none" : "pilot",
    msg: model.msg,
    ...(model.msg === "none" ? {} : { msgEpoch: model.msgEpoch }),
  };
}

function replay(trace: Trace) {
  return async () => {
    const f = await setupRequestedSession();
    const owner = asUser(f.t, f.owner);
    let claimedEpoch = 1;
    let operationId = "";
    let operations = 0;
    let lease: { run: number; fencing_token: string } | null = null;
    let delivery: Record<string, unknown> | null = null;
    let restartRequest = "";
    let sends = 0;
    let claims = 0;

    const head = () => f.t.run(({ db }) => db.get(f.head));
    const daemon = (epoch: number) => ({
      conversation_id: f.conversation,
      epoch,
      owner_device_id: machine,
      daemon_boot_id: boot,
      configuration_revision: 1,
      api_token: f.bearer,
    });
    const leaseFence = () => ({
      v: 1 as const,
      bearer: f.bearer,
      session: f.conversation,
      run: lease!.run,
      fencing_token: lease!.fencing_token,
    });
    const claimLease = async () => {
      const grant = await f.claim(`replay-claim-${++claims}`);
      if (grant.status !== "granted") throw new Error(JSON.stringify(grant));
      lease = { run: grant.run, fencing_token: grant.fencing_token };
    };
    const releaseLease = async () => {
      if (!lease) return;
      await f.t.mutation(
        internal.edgeRunLease.release,
        f.requestFence(lease.fencing_token, lease.run),
      );
      lease = null;
    };
    const settle = (outcome: "applied" | "failed") =>
      f.t.mutation(internal.edgeDelivery.settle, {
        ...(delivery as any),
        outcome,
        ...(outcome === "failed"
          ? { retryable: true, detail: "the turn ended without effect" }
          : {}),
      });
    const send = () =>
      owner.mutation(api.pendingMessages.sendMessageToSession, {
        conversation_id: f.conversation,
        content: `replay send ${++sends}`,
        client_id: `replay-send-${sends}`,
        human: true,
      });
    const restart = (requestId?: string) =>
      owner.mutation(api.sessionRestart.restartSession, {
        conversation_id: f.conversation,
        ...(requestId ? { request_id: requestId } : {}),
      });

    const transitions: Record<
      string,
      ((before: ModelState, after: ModelState) => Promise<unknown>) | null
    > = {
      ClaimStart: async (before) => {
        claimedEpoch = (await head())!.current_epoch;
        if (before.bstate !== "failed-retryable")
          operationId = `replay-op-${++operations}`;
        await f.t.mutation(api.executionBindings.claimExecutionStart, {
          ...daemon(claimedEpoch),
          protocol_version: 1,
          required_capabilities: caps,
          proposed_operation_id: operationId,
        });
      },
      PublishReady: async (_before, after) => {
        const published = await f.t.mutation(
          api.executionBindings.publishReadyBinding,
          {
            conversation_id: f.conversation,
            epoch: claimedEpoch,
            owner_device_id: machine,
            daemon_boot_id: boot,
            api_token: f.bearer,
            requested_agent: "codex",
            actual_agent: "codex",
            transport: "app-server",
            handle: ownedHandle,
            runtime_id: `thr_replay_${claimedEpoch}`,
            operation_id: operationId,
            applied_configuration_revision: 1,
            protocol_version: 1,
            capabilities: caps,
          },
        );
        if (published.accepted && after.leaseHolder !== "none")
          await claimLease();
      },
      StartFailed: (_before, after) =>
        f.t.mutation(api.executionBindings.publishStartFailedBeforeEffect, {
          ...daemon(claimedEpoch),
          operation_id: operationId,
          failure_code: "spawn-failed",
          failure_message: "the runtime did not start",
          failure_retryable: after.bstate === "failed-retryable",
        }),
      StartAmbiguous: () =>
        f.t.mutation(api.executionBindings.publishStartAmbiguous, {
          ...daemon(claimedEpoch),
          operation_id: operationId,
          failure_code: "spawn-unknown",
          failure_message: "the runtime may have started",
          failure_retryable: false,
        }),
      Dispose: async () => {
        await f.t.mutation(api.executionBindings.publishRuntimeDisposition, {
          ...daemon(claimedEpoch),
          runtime_id: `thr_replay_${claimedEpoch}`,
          disposition: "stopped",
          reason: "the runtime exited",
          fencing_token: lease?.fencing_token,
        });
        await releaseLease();
      },
      Resume: async (before, after) => {
        if (after.msg === "pending" && before.msg !== "pending") await send();
        else {
          restartRequest = `replay-restart-${++operations}`;
          await restart(restartRequest);
        }
      },
      Recover: async (before, after) => {
        if (after.msg === "pending" && before.msg !== "pending") await send();
        else
          await owner.mutation(api.sessionRestart.repairSession, {
            conversation_id: f.conversation,
          });
      },
      RestartReplay: () => restart(restartRequest),
      FeedWake: () => claimLease(),
      StartTurn: async () => {
        const permit = await f.t.mutation(
          internal.edgeDelivery.next,
          leaseFence(),
        );
        if (permit.status !== "permit") throw new Error(JSON.stringify(permit));
        delivery = {
          ...leaseFence(),
          attempt_id: permit.attempt_id,
          delivery_id: permit.delivery_id,
          seq: permit.seq,
          intent: permit.intent,
          sender: permit.sender,
        };
        await f.t.mutation(internal.edgeDelivery.start, delivery as any);
      },
      EndTurn: () => settle("applied"),
      DeliverEscape: () => settle("applied"),
      LateSettle: (_before, after) =>
        settle(after.msg === "delivered" ? "applied" : "failed"),
      Stop: async (_before, after) => {
        if (after.stopBy === "close") {
          await owner.mutation(api.dispatch.dispatch, {
            action: "closeSession",
            args: [f.conversation],
            patches: {
              conversations: {
                [f.conversation]: { inbox_dismissed_at: Date.now() },
              },
            },
          });
          return;
        }
        if (after.stopBy === "anchor")
          await f.t.run(async ({ db }) => {
            await db.patch(f.conversation, { persistent: true });
            await syncSessionStart(db, f.conversation);
          });
        await owner.mutation(api.sessionRestart.killSession, {
          conversation_id: f.conversation,
          mark_completed: after.stopBy === "kill",
        });
      },
      FinishStop: () => releaseLease(),
      Park: () => releaseLease(),
      Crash: () => releaseLease(),
      MemoryPark: () => releaseLease(),
      Upgrade: () => releaseLease(),
      ConfirmExit: () => releaseLease(),
      LegacyMarkActive: () =>
        f.t.mutation(api.conversationStatus.markSessionActive, {
          conversation_id: String(f.conversation),
          api_token: f.bearer,
        }),
      SendEscape: () =>
        owner.mutation(api.sessionRestart.sendEscapeToSession, {
          conversation_id: f.conversation,
          pressed_at: Date.now(),
        }),
      LeaseExpire: async () => {
        advance(leaseMs + 1);
        lease = null;
      },
    };

    expect(await project(f), "Init").toEqual(expected(trace.initial));
    let before = trace.initial;
    for (const [index, { action, state }] of trace.steps.entries()) {
      const step = transitions[action];
      expect(modelOnly.has(action), action).toBe(
        step === undefined || action === "LeaseExpire",
      );
      if (step) await step(before, state);
      expect(await project(f), `${index + 1} ${action}`).toEqual(
        expected(state),
      );
      before = state;
    }
  };
}

for (const [name, trace] of Object.entries(traces as Record<string, Trace>)) {
  if (skipped[name]) {
    test.skip(`OwnedSessionLifecycle/${name} (skipped)`, () => {});
    continue;
  }
  if (gaps.has(name))
    test.failing(`OwnedSessionLifecycle/${name} (gap)`, replay(trace));
  else test(`OwnedSessionLifecycle/${name}`, replay(trace));
}

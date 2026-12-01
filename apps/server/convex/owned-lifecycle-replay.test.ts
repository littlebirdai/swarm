import { cardPromptDigest } from "../test-helpers/approval-card-digest.testkit";
import { registerFixtureBoot } from "../test-helpers/execution-boot.testkit";
import {
  afterEach,
  beforeEach,
  expect,
  jest,
  setSystemTime,
  test,
} from "bun:test";
import { OWNED_RUNTIMES } from "@codecast/agent-clients/executionBinding";
import {
  parseCommandsNextResponse,
  parsePermitsNextResponse,
  STEER_BATON_CAPABILITY,
  TAKEOVER_FENCE_CAPABILITY,
} from "@codecast/edge-contract";
import traces from "./owned-lifecycle-traces.fixture.json";
import { asUser, requireFixture } from "../test-helpers/database.testkit";
import {
  device,
  moveDriverFixture,
  targetBoot,
} from "../test-helpers/move-driver.testkit";
import { finishMoveFiles } from "../test-helpers/move-files.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import {
  boot,
  leaseMs,
  machine,
  ownedRuntimeCapabilities,
  setupRunLease,
  start,
} from "../test-helpers/run-lease.testkit";
import { api, internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { MOVE_FILES_POLL_MS } from "./lib/edge/device-move-files.state";
import { sessionStartOf, syncSessionStart } from "./lib/sessionStarts";

type Trace = (typeof traces)[keyof typeof traces];
type TraceState = Trace["initial"] | Trace["steps"][number]["state"];
type Fixture = Awaited<ReturnType<typeof setupRunLease>>;
type MoveFixture = Awaited<ReturnType<typeof moveDriverFixture>>;

const ownedHandle =
  OWNED_RUNTIMES.codex.checkpointPrefix +
  JSON.stringify({
    threadId: "thr_owned_replay",
    sandbox: "read-only",
    approvalPolicy: "on-request",
  });
const caps = ownedRuntimeCapabilities();
const observationSteps = new Set(["OrphanExit", "ReapOldChild", "SwitchBegin"]);
const promptId = "replay-prompt";

beforeEach(() => {
  jest.useFakeTimers({ now: start });
  setSystemTime(new Date(start));
});
afterEach(() => {
  jest.useRealTimers();
  setSystemTime();
});

async function prepare(f: Fixture) {
  await registerFixtureBoot(f.t, {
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
      capabilities: [
        ...requireFixture(binding.capabilities, "binding capabilities"),
        STEER_BATON_CAPABILITY,
      ],
      required_capabilities: [
        ...binding.required_capabilities,
        STEER_BATON_CAPABILITY,
      ],
    });
    await syncSessionStart(db, f.conversation);
  });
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
    const epoch = requireFixture(head.current_epoch, "current execution epoch");
    const binding = await db
      .query("execution_bindings")
      .withIndex("by_conversation_epoch", (q) =>
        q.eq("conversation_id", f.conversation).eq("epoch", epoch),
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
    const projection = await db
      .query("run_turn_projections")
      .withIndex("by_conversation_run", (q) =>
        q.eq("conversation_id", f.conversation).eq("run", epoch),
      )
      .unique();
    const turn = projection?.open_turn ?? null;
    const answers = (await db.query("edge_prompt_answers").collect()).filter(
      (row) =>
        row.conversation_id === f.conversation && row.finished_at === undefined,
    );
    const claim = (await db.query("claims").collect()).find(
      (row) => row.conversation_id === f.conversation && row.takeover,
    );
    const msg = messageState(message);
    const bootRow = await db
      .query("execution_daemon_boots")
      .withIndex("by_user_device", (q) =>
        q.eq("user_id", f.owner).eq("owner_device_id", machine),
      )
      .unique();
    return {
      conv: card?.execution_stopped ? "stopped" : "active",
      epoch,
      admission: head.admission_epoch,
      bstate: bindingState(binding),
      leaseHolder: leases.length > 0 ? "pilot" : "none",
      msg,
      ...(msg === "none" ? {} : { msgEpoch: message?.execution_epoch }),
      openTurn: turn !== null,
      prompt:
        answers.length > 0
          ? "answered"
          : (turn?.prompt_ids.length ?? 0) > 0
            ? "open"
            : "none",
      takeover:
        !claim?.takeover || turn === null || claim.takeover.turn !== turn.id
          ? "none"
          : claim.takeover.state === "recorded"
            ? "recorded"
            : "pending",
      restartReqs: head.restart_generation ?? 0,
      reconciled: bootRow?.reconciled_at !== undefined,
    };
  });
}

function expected(state: TraceState) {
  return {
    conv: state.conv,
    epoch: state.epoch,
    admission: state.admission,
    bstate: state.bstate,
    leaseHolder: state.leaseHolder === "none" ? "none" : "pilot",
    msg: state.msg,
    ...(state.msg === "none" ? {} : { msgEpoch: state.msgEpoch }),
    openTurn: state.openTurn,
    prompt: state.prompt,
    takeover: state.takeover,
    restartReqs: state.restartReqs,
    reconciled: state.reconciled,
  };
}

function replay(trace: Trace, moving: boolean) {
  return async () => {
    const m: MoveFixture | null = moving
      ? await moveDriverFixture(true, false)
      : null;
    const f: Fixture = m ?? (await setupRunLease());
    await prepare(f);
    const owner = asUser(f.t, f.owner);
    let device_ = { machine, boot, bearer: f.bearer };
    let claimedEpoch = 1;
    let operationId = "";
    let operations = 0;
    let lease: { run: number; fencing_token: string } | null = null;
    let delivery: Record<string, unknown> | null = null;
    let restartRequest = "";
    let moveId = "";
    let sends = 0;
    let claims = 0;
    let turnId = "";
    let other: Doc<"users">["_id"] | null = null;

    const head = () => f.t.run(({ db }) => db.get(f.head));
    const daemon = (epoch: number) => ({
      conversation_id: f.conversation,
      epoch,
      owner_device_id: device_.machine,
      daemon_boot_id: device_.boot,
      api_token: device_.bearer,
    });
    const leaseFence = () => ({
      v: 1 as const,
      bearer: device_.bearer,
      session: f.conversation,
      run: lease!.run,
      fencing_token: lease!.fencing_token,
    });
    const renewLease = async () => {
      const renewed = await f.t.mutation(internal.edgeRunLease.renew, {
        conversation_id: f.conversation,
        bearer: device_.bearer,
        run: lease!.run,
        fencing_token: lease!.fencing_token,
        stopping: true,
      });
      expect(renewed.status, "renew keeps the lease").toBe("renewed");
    };
    const edgeFence = () => ({
      v: 1 as const,
      session: f.conversation,
      run: lease!.run,
      fencing_token: lease!.fencing_token,
    });
    const post = async (route: string, body: object) => {
      const response = await f.t.fetch(`/edge/v1/${route}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${device_.bearer}`,
        },
        body: JSON.stringify(body),
      });
      return response.json();
    };
    const beginBoot = async () => {
      device_ = { ...device_, boot: `${device_.boot}-next` };
      await f.t.mutation(api.executionBindings.startExecutionDaemonBoot, {
        owner_device_id: device_.machine,
        daemon_boot_id: device_.boot,
        api_token: device_.bearer,
      });
      expect(
        await f.claim("unreconciled", { boot: device_.boot }),
      ).toMatchObject({
        status: "busy",
        reason: "boot_reconciling",
      });
    };
    const claimLease = async () => {
      const grant = await f.t.mutation(internal.edgeRunLease.claim, {
        conversation_id: f.conversation,
        bearer: device_.bearer,
        machine: device_.machine,
        boot: device_.boot,
        claim_id: `replay-claim-${++claims}`,
      });
      if (grant.status !== "granted") throw new Error(JSON.stringify(grant));
      lease = { run: grant.run, fencing_token: grant.fencing_token };
    };
    const releaseLease = async () => {
      if (!lease) return;
      await f.t.mutation(internal.edgeRunLease.release, {
        conversation_id: f.conversation,
        bearer: device_.bearer,
        run: lease.run,
        fencing_token: lease.fencing_token,
      });
      lease = null;
    };
    const append = async (kind: string, body: object) => {
      const cursor = await f.t.run(({ db }) =>
        db
          .query("run_event_cursors")
          .withIndex("by_conversation_run", (q) =>
            q.eq("conversation_id", f.conversation).eq("run", lease!.run),
          )
          .unique(),
      );
      await f.t.mutation(internal.edgeRunLease.append, {
        conversation_id: f.conversation,
        bearer: device_.bearer,
        run: lease!.run,
        fencing_token: lease!.fencing_token,
        events_json: JSON.stringify([
          {
            v: 1,
            session: f.conversation,
            run: lease!.run,
            source: "provider",
            turn: turnId,
            at: Date.now(),
            seq: (cursor?.last_event_seq ?? 0) + 1,
            kind,
            body,
          },
        ]),
      });
    };
    const settle = (outcome: "applied" | "failed") =>
      f.t.mutation(internal.edgeDelivery.settle, {
        ...(delivery as any),
        outcome,
        ...(outcome === "failed"
          ? { retryable: true, detail: "the turn ended without effect" }
          : {}),
      });
    const endTurn = async () => {
      await append("turn.ended", { reason: "completed" });
      await settle("applied");
    };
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
    const openTurn = async () =>
      (
        await f.t.run(({ db }) =>
          db
            .query("run_turn_projections")
            .withIndex("by_conversation_run", (q) =>
              q.eq("conversation_id", f.conversation).eq("run", lease!.run),
            )
            .unique(),
        )
      )?.open_turn;
    const pulse = async (ms = 0) => {
      jest.advanceTimersByTime(ms);
      await f.t.finishInProgressScheduledFunctions();
    };

    const transitions: Record<
      string,
      ((before: TraceState, after: TraceState) => Promise<unknown>) | null
    > = {
      ClaimStart: async (before) => {
        claimedEpoch = requireFixture(
          (await head())?.current_epoch,
          "current execution epoch",
        );
        if (
          before.bstate !== "failed-retryable" &&
          before.bstate !== "starting"
        )
          operationId = `replay-op-${++operations}`;
        await f.t.mutation(api.executionBindings.claimExecutionStart, {
          ...daemon(claimedEpoch),
          configuration_revision: device_.machine === device ? 2 : 1,
          protocol_version: 1,
          required_capabilities: caps,
          proposed_operation_id: operationId,
        });
      },
      PublishReady: async (_before, after) => {
        const published = await f.t.mutation(
          api.executionBindings.publishReadyBinding,
          {
            ...daemon(claimedEpoch),
            requested_agent: "codex",
            actual_agent: "codex",
            transport: "app-server",
            handle: ownedHandle,
            runtime_id: `thr_replay_${claimedEpoch}`,
            operation_id: operationId,
            applied_configuration_revision: device_.machine === device ? 2 : 1,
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
          configuration_revision: 1,
          operation_id: operationId,
          failure_code: "spawn-failed",
          failure_message: "the runtime did not start",
          failure_retryable: after.bstate === "failed-retryable",
        }),
      StartAmbiguous: () =>
        f.t.mutation(api.executionBindings.publishStartAmbiguous, {
          ...daemon(claimedEpoch),
          configuration_revision: 1,
          operation_id: operationId,
          failure_code: "spawn-unknown",
          failure_message: "the runtime may have started",
          failure_retryable: false,
        }),
      Dispose: async () => {
        await f.t.mutation(api.executionBindings.publishRuntimeDisposition, {
          ...daemon(claimedEpoch),
          configuration_revision: 1,
          runtime_id: `thr_replay_${claimedEpoch}`,
          disposition: "stopped",
          reason: "the runtime exited",
          fencing_token: lease?.fencing_token,
        });
        await releaseLease();
      },
      Resume: async (before, after) => {
        if (after.restartReqs !== before.restartReqs) {
          restartRequest = `replay-restart-${++operations}`;
          await restart(restartRequest);
        } else if (after.msg === "pending" && before.msg !== "pending")
          await send();
        else
          await owner.mutation(api.users.resumeSession, {
            conversation_id: f.conversation,
          });
      },
      Recover: () =>
        owner.mutation(api.sessionRestart.repairSession, {
          conversation_id: f.conversation,
        }),
      RestartReplay: () => restart(restartRequest),
      SwitchEnd: () => restart(),
      FeedRestart: async () => {
        await releaseLease();
        await claimLease();
      },
      FeedWake: async () => {
        if (device_.boot !== boot && device_.machine === machine) {
          const row = await f.t.mutation(
            api.executionBindings.claimExecutionStart,
            {
              ...daemon(claimedEpoch),
              configuration_revision: 1,
              protocol_version: 1,
              required_capabilities: caps,
              proposed_operation_id: operationId,
            },
          );
          expect(row.state).toBe("ready");
        }
        await claimLease();
      },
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
        turnId = `replay-turn-${permit.delivery_id}`;
        await append("turn.started", {
          starter: { kind: "person", id: f.owner },
        });
      },
      EndTurn: endTurn,
      DeliverEscape: endTurn,
      LateSettle: (_before, after) =>
        settle(after.msg === "delivered" ? "applied" : "failed"),
      OpenPrompt: () =>
        append("prompt.opened", { prompt_id: promptId, kind: "permission" }),
      AnswerPrompt: async () => {
        const result = await f.t.mutation(api.approvalDecisions.decide, {
          api_token: device_.bearer,
          conversation_id: f.conversation,
          fencing_token: lease!.fencing_token,
          run_id: `fenced:${lease!.run}`,
          stage: "provider_asked",
          kind: "permission",
          aspects: [
            {
              class: "plain",
              permission: "bash",
              patterns: ["git status"],
              always: ["git status"],
            },
          ],
          tool_name: "Bash",
          arguments_preview: "git status",
          request_key: promptId,
          fenced_prompt_id: promptId,
          fenced_prompt_turn_id: turnId,
        });
        const card = "card_id" in result ? result.card_id : undefined;
        expect(card).toBeDefined();
        await owner.mutation(api.approvalDecisions.answer, {
          card_id: card!,
          prompt_digest: await cardPromptDigest(f.t, card!),
          remember: false,
          answer: { type: "allow" },
        });
      },
      ApplyAnswer: async () => {
        const parsed = parseCommandsNextResponse(
          await post("commands.next", {
            v: 1,
            machine: device_.machine,
            boot: device_.boot,
          }),
        );
        if (!parsed.ok || parsed.value.status !== "command")
          throw new Error(JSON.stringify(parsed));
        await post("commands.result", {
          v: 1,
          machine: device_.machine,
          boot: device_.boot,
          command_id: parsed.value.command_id,
          claim: parsed.value.claim,
          outcome: "completed",
          output: null,
        });
        await append("prompt.settled", {
          prompt_id: promptId,
          by: { kind: "person", id: f.owner },
          answer: { behavior: "allow" },
        });
      },
      StartTakeover: async () => {
        other = await f.t.run(async ({ db }) => {
          const id = await fixtureRows(db, "replay takeover").user();
          await db.patch(f.conversation, { owner_user_id: id });
          const head = await db.get(f.head);
          const epoch = requireFixture(
            head?.current_epoch,
            "current execution epoch",
          );
          const binding = (await db
            .query("execution_bindings")
            .withIndex("by_conversation_epoch", (q) =>
              q.eq("conversation_id", f.conversation).eq("epoch", epoch),
            )
            .unique())!;
          await db.patch(binding._id, {
            capabilities: [
              ...requireFixture(binding.capabilities, "binding capabilities"),
              TAKEOVER_FENCE_CAPABILITY,
            ],
          });
          return id;
        });
        const turn = await openTurn();
        if (!turn) throw new Error("Expected an open turn");
        await asUser(f.t, other).mutation(api.collab.takeOverSteer, {
          conversation_id: f.conversation,
          expected: {
            id: turn.id,
            run: lease!.run,
            start_event_seq: turn.start_event_seq ?? 0,
          },
          expected_holder: f.owner,
          expected_token: null,
        });
      },
      AckTakeover: async () => {
        const parsed = parsePermitsNextResponse(
          await post("permits.next", edgeFence()),
        );
        if (!parsed.ok || parsed.value.status !== "takeover_fence")
          throw new Error(JSON.stringify(parsed));
        await post("takeover.ack", {
          ...edgeFence(),
          fence_id: parsed.value.fence_id,
          turn: parsed.value.turn,
          baton_token: parsed.value.baton_token,
        });
      },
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
      FinishStop: releaseLease,
      Park: releaseLease,
      Crash: releaseLease,
      MemoryPark: releaseLease,
      Upgrade: async () => {
        await releaseLease();
        await beginBoot();
      },
      DaemonCrash: beginBoot,
      BootReconcile: () =>
        registerFixtureBoot(f.t, {
          owner_device_id: device_.machine,
          daemon_boot_id: device_.boot,
          api_token: device_.bearer,
          owned_agents: ["codex"],
        }),
      ConfirmExit: releaseLease,
      LegacyMarkActive: async () => {
        const status = () =>
          f.t.run(async ({ db }) => (await db.get(f.conversation))?.status);
        const before = await status();
        await f.t.mutation(api.conversationStatus.markSessionActive, {
          conversation_id: String(f.conversation),
          api_token: f.bearer,
        });
        expect(await status(), "LegacyMarkActive status").toBe(before);
      },
      CloseUnconfirmed: renewLease,
      RestartUnconfirmed: renewLease,
      SendEscape: () =>
        owner.mutation(api.sessionRestart.sendEscapeToSession, {
          conversation_id: f.conversation,
          pressed_at: Date.now(),
        }),
      BeginMove: async () => {
        moveId = await f.t.mutation(internal.edgeRunLease.recordMove, {
          conversation_id: f.conversation,
          expected_source_epoch: 1,
          destination_device_id: device,
          destination_runner_id: f.owner,
        });
      },
      SourceStop: async () => {
        await post("move.source-stopped", {
          ...edgeFence(),
          move_id: moveId,
          boot,
          runtime: `thr_replay_${claimedEpoch}`,
        });
        lease = null;
      },
      CompleteMove: async () => {
        await registerFixtureBoot(f.t, {
          api_token: m!.targetToken,
          owner_device_id: device,
          daemon_boot_id: targetBoot,
          owned_agents: ["codex"],
        });
        await pulse();
        await finishMoveFiles(f.t);
        await pulse(MOVE_FILES_POLL_MS);
        await pulse(MOVE_FILES_POLL_MS);
        device_ = { machine: device, boot: targetBoot, bearer: m!.targetToken };
        claimedEpoch = (await head())!.pending_epoch ?? 2;
        operationId = "replay-destination-op";
        await f.t.mutation(api.executionBindings.claimExecutionStart, {
          ...daemon(claimedEpoch),
          configuration_revision: 2,
          protocol_version: 1,
          required_capabilities: caps,
          proposed_operation_id: operationId,
        });
        await f.t.mutation(api.executionBindings.publishReadyBinding, {
          ...daemon(claimedEpoch),
          requested_agent: "codex",
          actual_agent: "codex",
          transport: "app-server",
          handle: ownedHandle,
          runtime_id: `thr_replay_${claimedEpoch}`,
          operation_id: operationId,
          applied_configuration_revision: 2,
          protocol_version: 1,
          capabilities: caps,
        });
        await f.t.finishAllScheduledFunctions(() =>
          jest.runOnlyPendingTimers(),
        );
      },
      LeaseExpire: async () => {
        jest.advanceTimersByTime(leaseMs + 1);
        setSystemTime(new Date(Date.now()));
        lease = null;
      },
    };

    expect(await project(f), "Init").toEqual(expected(trace.initial));
    let before: TraceState = trace.initial;
    for (const [index, { action, state }] of trace.steps.entries()) {
      const step = transitions[action];
      expect(observationSteps.has(action), action).toBe(step === undefined);
      if (step) await step(before, state);
      expect(await project(f), `${index + 1} ${action}`).toEqual(
        expected(state),
      );
      before = state;
    }
  };
}

for (const [name, trace] of Object.entries(traces)) {
  const run = replay(trace, name === "device-move");
  test(`OwnedSessionLifecycle/${name}`, run);
}

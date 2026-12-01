import type {
  AnswerRequest,
  ControlOutcome,
  DeliveryOutcome,
  InterruptRequest,
  ResumeSpec,
  StartSpec,
  SteerRequest,
} from "@codecast/provider-contract";
import { withoutSecrets } from "@codecast/secrets/secretShapes";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
  makeProviderEvents,
  pendingPromptLimit,
  type DurablePayload,
} from "./provider-events";
import { permissionChoice, permissionDisplay } from "./acp-input";
import { acpCommand, resolveAcpProfile } from "./acp-profile";
import {
  transitionAcpSession,
  type AcpSessionEvent,
  type AcpSessionState,
} from "./acp-state-machine";
import {
  acpTurnOutput,
  maxMessageLength,
  type AcpTurn,
} from "./acp-turn-output";
import { promptBlocks } from "./provider-input";
import { deliveryClientId, providerReceipts } from "./provider-receipts";
import {
  processError,
  rawFrames,
  ownProviderProcess,
  bestEffortReplies,
  AdapterError,
  type RpcId,
} from "./provider-process";
import {
  Initialize,
  LoadSession,
  NewSession,
  establishSession,
  Permission,
  PromptResult,
  RpcLine,
  SessionUpdate,
  Update,
} from "./acp-schema";
import {
  closed,
  inDoubt,
  refused,
  unsupported,
  type ProviderAdapterOptions,
  type RawProviderFrame,
} from "./options";

import { closeProvider, providerEnvelope } from "./provider-session";

type Prompt = {
  id: RpcId;
  choices: typeof Permission.Type.options;
  offered: ReturnType<typeof permissionDisplay>["options"];
  turnId: string | null;
};

const requestTimeout = "30 seconds";
export const openAcp = Effect.fn("acp.open")(function* (
  options: ProviderAdapterOptions,
  spec: StartSpec | ResumeSpec,
  scope: Scope.Closeable,
) {
  const profile = resolveAcpProfile(options.provider, options.acp);
  if (!profile)
    return yield* processError(
      "invalid-options",
      "No ACP profile matches this provider",
    );
  const capabilities = new Set(profile.capabilities);
  const updateMethods = new Set([
    "session/update",
    ...(profile.updateMethods ?? []),
  ]);
  const receipts = yield* providerReceipts(
    spec,
    capabilities.has("own") ? options.receiptJournal : undefined,
  );
  const transport = yield* ownProviderProcess(
    { ...options, env: options.env ?? {} },
    spec.cwd,
    scope,
    { name: "ACP", command: acpCommand(profile) },
  );

  const events = yield* makeProviderEvents("ACP");
  const replies = yield* bestEffortReplies(transport, scope);
  const envelope = yield* providerEnvelope(spec);
  const emit = events.emit;
  let checkpoint = "checkpoint" in spec ? spec.checkpoint : undefined;
  let seq = spec.afterSeq;
  const { retain, getUnknownPayloadCount } = rawFrames(options, spec);
  let turnNumber = spec.turnFloor ?? ("checkpoint" in spec ? spec.afterSeq : 0);
  let state: AcpSessionState<AcpTurn, Prompt> = {
    phase: "opening",
    turn: undefined,
    receipt: "untracked",
    prompts: new Map(),
  };
  const unresolved = new Set(
    "checkpoint" in spec ? spec.inDoubtDeliveryIds : [],
  );

  function advance(event: AcpSessionEvent<AcpTurn, Prompt>) {
    const previous = state;
    state = transitionAcpSession(previous, event);
    return state !== previous;
  }

  const closeProcess = yield* closeProvider(scope, transport, () => {
    advance({ type: "close_requested" });
  });
  const close = closeProcess.pipe(
    Effect.tap((outcome) =>
      Effect.sync(() => {
        if (outcome.status === "closed") advance({ type: "process_exited" });
      }),
    ),
  );

  function unavailable() {
    return state.phase === "closing" || state.phase === "closed";
  }

  function cancelledReply(id: RpcId) {
    return { id, result: { outcome: { outcome: "cancelled" } } };
  }

  function durable(payload: DurablePayload, turnId = state.turn?.id ?? null) {
    emit({
      ...envelope(),
      ...payload,
      turn: turnId,
      seq: ++seq,
    });
  }

  const output = acpTurnOutput(emit, envelope, durable);

  function finishTurn(active: AcpTurn, reason: string, rejected: boolean) {
    if (state.turn !== active) return;
    const prompts = state.prompts;
    const finished = advance(
      state.phase === "cancelling"
        ? { type: "cancel_finished" }
        : { type: "turn_finished", rejected },
    );
    if (!finished) return;
    if (state.receipt === "rejected")
      receipts.reject(active.request.delivery_id);
    for (const prompt of prompts.values())
      Queue.offerUnsafe(replies, cancelledReply(prompt.id));
    output.end(active, reason);
  }

  const confirmReceipt = Effect.fn("acp.confirmReceipt")(function* (
    active: AcpTurn,
    itemSuffix: string,
  ) {
    const sessionId = checkpoint;
    if (state.turn !== active || state.receipt !== "reserved" || !sessionId)
      return;
    const commit = receipts.observe(
      () => sessionId,
      active.id,
      `${active.id}:${itemSuffix}`,
      deliveryClientId(active.request.delivery_id),
    );
    if (!commit) return;
    const receipt = yield* commit;
    if (state.turn === active)
      advance({ type: "turn_confirmed", persisted: receipt !== undefined });
    if (receipt) {
      yield* events.awaitSpace();
      durable({ kind: "receipt", body: receipt }, active.id);
    }
  });

  const receive = Effect.fn("acp.receive")(function* ({
    line,
    base64Fragment,
  }: Pick<RawProviderFrame, "line" | "base64Fragment">) {
    const active = state.turn;
    if (base64Fragment) {
      yield* retain(line, "unknown", base64Fragment);
      return;
    }
    if (!line.trim()) return;
    const parsed = yield* Effect.result(
      Schema.decodeUnknownEffect(RpcLine)(line),
    );
    if (parsed._tag === "Failure") {
      yield* retain(line, "unknown");
      return;
    }

    const { id, method, params, result, error } = parsed.success;
    if (!method && id !== undefined) {
      const requestMethod = transport.pendingMethod(id);
      if (!requestMethod) {
        yield* retain(line, "unknown");
        return;
      }

      if (requestMethod === "session/prompt") {
        const decoded = yield* Effect.result(
          Schema.decodeUnknownEffect(PromptResult)(result),
        );
        yield* retain(
          line,
          error || decoded._tag === "Success" ? "decoded" : "unknown",
        );
        yield* events.awaitSpace();
        if (active?.rpcId === id && state.turn === active) {
          if (error || decoded._tag === "Failure") {
            durable({
              kind: "error",
              body: {
                class: "acp-prompt",
                message: error
                  ? withoutSecrets(error.message)
                  : "ACP did not report a stop reason",
                retryable: false,
              },
            });
          } else if (decoded.success.stopReason !== "cancelled") {
            yield* confirmReceipt(active, "prompt");
          }
          finishTurn(
            active,
            error
              ? "rpc-rejected"
              : decoded._tag === "Success"
                ? decoded.success.stopReason
                : "unknown",
            error !== undefined,
          );
        }
      } else {
        const schema =
          requestMethod === "initialize"
            ? Initialize
            : requestMethod === "session/new"
              ? NewSession
              : LoadSession;
        const checked = yield* Effect.result(
          Schema.decodeUnknownEffect(schema)(result),
        );
        yield* retain(
          line,
          error || checked._tag === "Success" ? "decoded" : "unknown",
        );
      }
      yield* transport.settle(id, result, error);
    } else if (id !== undefined && method) {
      if (
        method === "session/request_permission" &&
        !capabilities.has("prompts")
      ) {
        yield* retain(line, "decoded");
        Queue.offerUnsafe(replies, cancelledReply(id));
        return;
      }
      const permission = yield* Effect.result(
        Schema.decodeUnknownEffect(Permission)(params),
      );
      if (
        method === "session/request_permission" &&
        permission._tag === "Success" &&
        permission.success.sessionId === checkpoint &&
        permission.success.options.length > 0
      ) {
        const prompt_id = `${spec.run}:permission:${typeof id}:${id}`;
        const display = permissionDisplay(permission.success);
        yield* retain(line, "decoded");
        yield* events.awaitSpace();
        const promptTurn = state.turn;
        if (state.prompts.has(prompt_id)) return;
        if (
          promptTurn !== active ||
          state.prompts.size >= pendingPromptLimit ||
          !advance({
            type: "prompt_opened",
            id: prompt_id,
            prompt: {
              id,
              choices: permission.success.options,
              offered: display.options,
              turnId: promptTurn?.id ?? null,
            },
          })
        ) {
          Queue.offerUnsafe(replies, cancelledReply(id));
          return;
        }
        const call = permission.success.toolCall;
        options.onAcpPrompt?.({
          promptId: prompt_id,
          requestKey: `acp:${checkpoint}:${call?.toolCallId ?? id}`,
          method: "session/request_permission",
          params: { kind: call?.kind, rawInput: call?.rawInput },
          filePaths: [],
          summary: display.summary ?? "",
        });
        durable(
          {
            kind: "prompt.opened",
            body: {
              prompt_id,
              kind: "permission",
              ...display,
            },
          },
          active?.id ?? null,
        );
      } else {
        yield* retain(line, "unknown");
        Queue.offerUnsafe(replies, {
          id,
          error: { code: -32601, message: "Unsupported ACP client request" },
        });
      }
    } else if (method !== undefined && updateMethods.has(method)) {
      const update = yield* Effect.result(
        Schema.decodeUnknownEffect(Update)(params),
      );
      if (
        update._tag === "Success" &&
        checkpoint &&
        update.success.sessionId === checkpoint
      ) {
        if (update.success._meta?.isReplay) {
          yield* retain(line, "replay");
          return;
        }
        const decoded = yield* Effect.result(
          Schema.decodeUnknownEffect(SessionUpdate)(update.success.update),
        );
        if (decoded._tag === "Success") {
          const payload = decoded.success;
          const outOfTurn =
            !active &&
            (payload.sessionUpdate === "user_message_chunk" ||
              payload.sessionUpdate === "agent_message_chunk");
          const oversizedUser =
            active &&
            payload.sessionUpdate === "user_message_chunk" &&
            (active.userEmitted ||
              active.userText.length + payload.content.text.length >
                maxMessageLength);
          yield* retain(
            line,
            outOfTurn || oversizedUser ? "unknown" : "decoded",
          );
          if (!outOfTurn && !oversizedUser) {
            yield* events.awaitSpace();
            if (unavailable()) return;
            output.update(payload, active);
            if (
              active &&
              (payload.sessionUpdate === "user_message_chunk" ||
                payload.sessionUpdate === "agent_message_chunk" ||
                payload.sessionUpdate === "tool_call")
            )
              yield* confirmReceipt(active, payload.sessionUpdate);
          }
          return;
        }
      }
      yield* retain(line, "unknown");
    } else {
      yield* retain(line, "unknown");
    }
  });

  const pump = Stream.fromAsyncIterable(transport.frames(), (cause) =>
    cause instanceof AdapterError
      ? cause
      : processError("read-failed", "Could not read ACP output", cause),
  ).pipe(
    Stream.runForEach(receive),
    Effect.andThen(Effect.promise(() => transport.exit)),
    Effect.tap((reason) =>
      Effect.gen(function* () {
        const active = state.turn;
        advance({ type: "process_exited" });
        yield* events.awaitSpace();
        if (active) output.end(active, reason);
        durable({ kind: "session.ended", body: { reason } });
        yield* events.end;
      }),
    ),
    Effect.onExit((exit) =>
      Effect.gen(function* () {
        if (exit._tag === "Failure") {
          if (!unavailable() && advance({ type: "process_exited" }))
            transport.terminate();
          yield* events.fail(exit.cause);
        }
        yield* transport.failPending(
          processError("channel-ended", "ACP output ended"),
        );
      }),
    ),
    Effect.ignoreCause,
  );
  yield* Effect.forkIn(pump, scope);
  yield* Scope.addFinalizer(
    scope,
    Effect.sync(() => {
      advance({ type: "close_requested" });
      transport.fence();
    }).pipe(Effect.andThen(events.unsubscribe)),
  );

  const roundTrip = Effect.fn("acp.roundTrip")(function* (
    method: string,
    params: object,
    timeout: typeof requestTimeout | "1 hour",
  ) {
    const request = yield* transport.request(method, params);
    return yield* Effect.andThen(request.send(), request.awaitResponse).pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(processError("timeout", `ACP ${method} timed out`)),
      }),
    );
  });

  const established = yield* Effect.result(
    establishSession(options, spec, roundTrip).pipe(
      Effect.flatMap((sessionId) =>
        state.phase === "opening" && events.open()
          ? Effect.succeed(sessionId)
          : Effect.fail(
              processError(
                "event-overflow",
                "ACP events overflowed before opening the session",
              ),
            ),
      ),
    ),
  );
  if (established._tag === "Failure") {
    advance({ type: "open_failed" });
    const cleanup = yield* close;
    if (cleanup.status === "failed")
      return yield* processError(
        "cleanup-uncertain",
        cleanup.message,
        established.failure,
      );
    return yield* established.failure;
  }
  const sessionId = established.success;
  checkpoint = sessionId;
  advance({ type: "opened" });
  for (const receipt of receipts.replay)
    durable({ kind: "receipt", body: receipt }, null);

  function validFence(expected: { run: number; fencing_token: string }) {
    return (
      expected.run === spec.run && expected.fencing_token === spec.fencing_token
    );
  }

  function staleTurn() {
    return {
      status: "stale",
      observed: { kind: "turn", turn: state.turn?.id ?? null },
    } as const;
  }

  function checkSteer(request: SteerRequest) {
    if (unavailable()) return closed;
    if (!validFence(request.expected)) return staleTurn();
    const existing = receipts.retry(request.delivery_id);
    if (existing) return existing;
    if (request.expected.turn !== (state.turn?.id ?? null)) return staleTurn();
    if (state.phase !== "idle") return unsupported("steer-mid-turn");
  }

  const steer = Effect.fn("acp.steer")(function* (
    request: SteerRequest,
  ): Effect.fn.Return<DeliveryOutcome> {
    if (unavailable()) return closed;
    if (!validFence(request.expected)) return staleTurn();
    let existing = receipts.retry(request.delivery_id);
    if (!existing) {
      const stored = yield* Effect.result(
        receipts.find(sessionId, request.delivery_id),
      );
      if (stored._tag === "Failure")
        return inDoubt("unknown", stored.failure.code, stored.failure.message);
      if (stored.success)
        existing = { status: "duplicate", receipt: stored.success };
    }
    if (existing) return existing;
    if (unresolved.has(request.delivery_id))
      return inDoubt(
        "unknown",
        "receipt-pending",
        "Delivery has no committed receipt yet",
      );
    const preflight = checkSteer(request);
    if (preflight) return preflight;
    const blocks = yield* Effect.result(
      Effect.tryPromise({
        try: (signal) => promptBlocks(request.input, signal, "ACP"),
        catch: (error) => processError("input", String(error), error),
      }),
    );
    const afterRead = checkSteer(request);
    if (afterRead) return afterRead;
    if (blocks._tag === "Failure")
      return refused(blocks.failure.code, blocks.failure.message);
    if (blocks.success.length === 0)
      return refused("empty-input", "ACP prompt is empty");

    const rpc = yield* transport.request("session/prompt", {
      sessionId,
      prompt: blocks.success,
    });
    const sent = yield* Effect.result(
      rpc.send<DeliveryOutcome>(() => {
        const beforeWrite = checkSteer(request);
        if (beforeWrite) return Result.fail(beforeWrite);
        const reserved = receipts.reserve(request.delivery_id);
        if (reserved) return Result.fail(reserved);
        const active: AcpTurn = {
          id: `${spec.run}:${++turnNumber}`,
          rpcId: rpc.id,
          request,
          userText: "",
          userEmitted: false,
          assistantText: "",
          assistantIndex: 0,
        };
        advance({
          type: "steer_requested",
          turn: active,
          tracked: receipts.enabled,
        });
        durable({ kind: "turn.started", body: {} });
        return Result.succeed(undefined);
      }),
    );
    if (sent._tag === "Failure") {
      if (state.turn?.rpcId === rpc.id) advance({ type: "prompt_send_failed" });
      return sent.failure instanceof AdapterError
        ? writeOutcome(sent.failure)
        : sent.failure;
    }
    if (state.turn?.rpcId === rpc.id) advance({ type: "prompt_sent" });
    return inDoubt(
      "best-effort",
      "no-receipt",
      receipts.enabled
        ? "ACP has not confirmed a journaled user message"
        : "ACP does not record delivery IDs",
    );
  });

  function writeOutcome({ code, message }: AdapterError) {
    if (code === "channel-closed") return closed;
    if (code === "write-queue-timeout") return refused(code, message);
    return inDoubt("unknown", code, message);
  }

  function writeControl<Kind extends "turn" | "prompt">(
    capability: "interrupt" | "prompts",
    plan: () => Result.Result<readonly object[], ControlOutcome<Kind>>,
  ) {
    return Effect.suspend<ControlOutcome<Kind>, never, never>(() => {
      if (unavailable()) return Effect.succeed(closed);
      if (!capabilities.has(capability))
        return Effect.succeed(unsupported(capability));
      return Effect.match(transport.write(plan), {
        onFailure: (error) =>
          error instanceof AdapterError ? writeOutcome(error) : error,
        onSuccess: () =>
          inDoubt(
            "best-effort",
            "no-control-ack",
            "ACP does not acknowledge this control write",
          ),
      });
    });
  }

  const interrupt = Effect.fn("acp.interrupt")(
    (request: InterruptRequest): Effect.Effect<ControlOutcome<"turn">> =>
      writeControl<"turn">("interrupt", () => {
        if (unavailable()) return Result.fail(closed);
        const active = state.turn;
        if (
          !active ||
          !validFence(request.expected) ||
          request.expected.turn !== active.id
        )
          return Result.fail(staleTurn());
        const prompts = state.prompts;
        if (!advance({ type: "cancel_requested" }))
          return Result.fail(staleTurn());
        return Result.succeed([
          ...[...prompts.values()].map((prompt) => cancelledReply(prompt.id)),
          { method: "session/cancel", params: { sessionId } },
        ]);
      }),
  );

  const answer = Effect.fn("acp.answer")(function* (
    request: AnswerRequest,
  ): Effect.fn.Return<ControlOutcome<"prompt">> {
    const { prompt_id } = request.expected;
    return yield* writeControl<"prompt">("prompts", () => {
      if (unavailable()) return Result.fail(closed);
      const prompt = state.prompts.get(prompt_id);
      if (!validFence(request.expected) || !prompt)
        return Result.fail({
          status: "stale",
          observed: {
            kind: "prompt",
            run: spec.run,
            prompt_id: [...state.prompts.keys()].at(-1) ?? null,
          },
        });
      const choice = permissionChoice(
        request.answer,
        prompt.choices,
        prompt.offered,
      );
      if (choice === undefined)
        return Result.fail(
          refused(
            "invalid-option",
            "Answer must select an available ACP permission option",
          ),
        );
      advance({
        type: choice.optionId === null ? "prompt_cancelled" : "prompt_answered",
        id: prompt_id,
      });
      durable(
        {
          kind: "prompt.settled",
          body: { prompt_id, by: request.by, answer: choice.answer },
        },
        prompt.turnId,
      );
      return Result.succeed([
        {
          id: prompt.id,
          result: {
            outcome:
              choice.optionId === null
                ? { outcome: "cancelled" }
                : { outcome: "selected", optionId: choice.optionId },
          },
        },
      ]);
    });
  });

  return {
    mode: "own" as const,
    getCheckpoint: () => sessionId,
    getProcessId: transport.getProcessId,
    processGone: transport.processGone,
    terminate: () => {
      advance({ type: "close_requested" });
      const outcome = transport.terminate();
      if (outcome.status === "closed") advance({ type: "process_exited" });
      return outcome;
    },
    getUnknownPayloadCount,
    getPendingPrompts: () =>
      [...state.prompts].flatMap(([id, { turnId }]) =>
        turnId ? [{ id, turn: turnId }] : [],
      ),
    recoveredReceipts: receipts.recovered,
    events: events.events,
    unsubscribe: events.unsubscribe,
    steer,
    interrupt,
    answer,
    close,
  };
});

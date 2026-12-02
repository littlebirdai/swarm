import {
  inspectApprovalHooks,
  codexApprovalHook,
  HooksList,
} from "./app-server-hooks";
import type {
  ControlOutcome,
  DeliveryOutcome,
  InterruptRequest,
  ResumeSpec,
  StartSpec,
  SteerRequest,
} from "@codecast/provider-contract";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { turnItems, wireInput } from "./app-server-items";
import { providerReceipts, deliveryClientId } from "./provider-receipts";
import {
  Initialize,
  InterruptReply,
  Notification,
  OpenOptions,
  RpcLine,
  SteerReply,
  ThreadReply,
  TurnReply,
} from "./app-server-schema";
import { prepareAnswer } from "./app-server-prompts";
import {
  appServerPromptReceiver,
  spawnParent,
  type ServerPrompt,
} from "./app-server-prompt-requests";
import { inDoubt, refused, type ProviderAdapterOptions } from "./options";
import { diagnostic, type DurablePayload } from "./provider-events";
import type { ProviderFrame } from "./provider-wire";
import { failedAction, project, providerSession } from "./provider-session";
import {
  AdapterError,
  processError,
  rawFrames,
  ownProviderProcess,
  type RpcId,
} from "./provider-process";
import {
  MAX_EXCLUSIVE_PROVIDER_VERSIONS,
  MIN_PROVIDER_VERSIONS,
  checkProviderVersion,
} from "./version";

const dialect = {
  name: "Codex app-server",
  command: ["codex", "app-server"],
} as const;
const noReceipt = inDoubt(
  "best-effort",
  "no-receipt",
  "Codex app-server does not record delivery IDs",
);
const waitingReceipt = inDoubt(
  "best-effort",
  "no-receipt",
  "Codex has not confirmed a journaled user item",
);
const rememberedTurns = 4_096;
const rememberedRequests = 128;

export const openAppServer = Effect.fn("app-server.open")(function* (
  options: ProviderAdapterOptions,
  spec: StartSpec | ResumeSpec,
  scope: Scope.Closeable,
) {
  const settings = yield* Schema.decodeUnknownEffect(OpenOptions)(
    spec.options ?? {},
  ).pipe(
    Effect.mapError((cause) =>
      processError(
        "invalid-options",
        "Invalid app-server thread options",
        cause,
      ),
    ),
  );
  const receipts = yield* providerReceipts(
    spec,
    settings.ephemeral ? undefined : options.receiptJournal,
  );
  const approvalPolicy =
    settings.approvalPolicy === "never" ? "never" : "untrusted";
  const hook = options.codexApprovalHookCommand;
  const command = options.command ?? dialect.command;
  const transport = yield* ownProviderProcess(
    { ...options, command: undefined, env: options.env ?? {} },
    spec.cwd,
    scope,
    {
      ...dialect,
      command: hook ? [...command, "-c", codexApprovalHook(hook)] : command,
    },
  );

  const {
    events,
    incoming,
    start,
    establish,
    awaitReply,
    envelope,
    projectEvent,
    checkTurn,
    close,
    answer: makeAnswer,
    respond,
    durable: canonical,
  } = yield* providerSession(
    spec,
    transport,
    scope,
    dialect.name,
    "app-server",
  );
  const { retain: retainRaw, getUnknownPayloadCount } = rawFrames(
    options,
    spec,
  );
  const prompts = new Map<string, ServerPrompt>();
  const subThreads = new Set<string>();
  const fileChanges = new Map<string, string[]>();
  const completed = new Set<string>();
  const sentTurns = new Map<
    number,
    {
      method: "turn/start" | "turn/steer";
      deliveryId: string;
    }
  >();
  let checkpoint: string | undefined;
  let starting: { id: number; request: SteerRequest } | undefined;
  let active:
    | { id: string; startId?: number; items: ReturnType<typeof turnItems> }
    | undefined;
  let unlocatedTurn = false;
  let hookRefused: string | undefined;
  let projection: Effect.Effect<void>[] = [];

  function retain(...args: Parameters<typeof retainRaw>) {
    projection.push(retainRaw(...args));
  }

  function durable(payload: DurablePayload, turn = active?.id ?? null) {
    projection.push(canonical(payload, turn));
  }

  function begin(turn: string) {
    if (active || completed.has(turn)) return;
    const items = turnItems(
      (payload) => durable(payload, turn),
      (body) => {
        const stamp = envelope();
        projection.push(
          projectEvent(() =>
            events.emit({ ...stamp, turn, kind: "message.delta", body }),
          ),
        );
      },
    );
    if (starting) items.associate(starting.id, starting.request);
    active = { id: turn, startId: starting?.id, items };
    starting = undefined;
    unlocatedTurn = false;
    durable({ kind: "turn.started", body: {} }, turn);
  }

  function finish(reason: string, message?: string) {
    if (!active) return;
    const turn = active.id;
    if (message)
      durable(
        {
          kind: "error",
          body: {
            class: "codex-turn",
            message: diagnostic(message),
            retryable: false,
          },
        },
        turn,
      );
    for (const [key, prompt] of prompts) {
      if (prompt.turn === turn) prompts.delete(key);
    }
    fileChanges.clear();
    durable({ kind: "turn.ended", body: { reason } }, turn);
    if (completed.size >= rememberedTurns) {
      const oldest = completed.values().next().value;
      if (oldest) completed.delete(oldest);
    }
    completed.add(turn);
    active = undefined;
  }

  function finishTurn(turn: typeof TurnReply.Type.turn) {
    finish(
      turn.status,
      turn.status === "failed"
        ? (turn.error?.message ?? "Codex turn failed")
        : undefined,
    );
  }

  function mapsToRun(threadId: string) {
    return threadId === checkpoint || subThreads.has(threadId);
  }

  function installThread(thread: typeof ThreadReply.Type.thread) {
    if (checkpoint === undefined) {
      for (const receipt of receipts.replay)
        durable({ kind: "receipt", body: receipt }, null);
    }
    checkpoint = thread.id;
    for (const previous of thread.turns?.slice(-rememberedTurns) ?? []) {
      if (previous.status !== "inProgress") completed.add(previous.id);
    }
    if (thread.status?.type === "active") {
      const live = thread.turns
        ?.filter((turn) => turn.status === "inProgress")
        .at(-1);
      if (live) begin(live.id);
      else unlocatedTurn = true;
    }
  }

  const appServerBoot = crypto.randomUUID();
  const promptNamespace = options.uniquePromptIds
    ? `${crypto.randomUUID()}:`
    : "";
  function promptId(id: RpcId) {
    return `${spec.run}:app-server:${promptNamespace}${typeof id}:${id}`;
  }

  const receivePrompt = appServerPromptReceiver({
    options,
    retain,
    respond,
    enqueue: (effect) => projection.push(effect),
    activeTurn: () => active?.id,
    rootThread: () => checkpoint,
    mapsToRun,
    promptId,
    fileChanges,
    appServerBoot,
    prompts,
    durable,
  });

  const responseSchemas = {
    initialize: Initialize,
    "hooks/list": HooksList,
    "thread/start": ThreadReply,
    "thread/resume": ThreadReply,
    "thread/read": ThreadReply,
    "turn/start": TurnReply,
    "turn/steer": SteerReply,
    "turn/interrupt": InterruptReply,
  } as const;
  const receiveResponse = Effect.fn("app-server.rpc-response")(function* (
    line: string,
    id: RpcId,
    result: unknown,
    error: typeof RpcLine.Type.error,
  ) {
    const pending = transport.pendingMethod(id);
    const remembered = typeof id === "number" ? sentTurns.get(id) : undefined;
    if (typeof id === "number") sentTurns.delete(id);
    const method = pending ?? remembered?.method;
    if (!method) return retain(line, "unknown");
    const schema: Schema.Codec<unknown> | undefined = Object.hasOwn(
      responseSchemas,
      method,
    )
      ? responseSchemas[method as keyof typeof responseSchemas]
      : undefined;
    if (!schema) {
      retain(line, "unknown");
      return;
    }
    const decoded = yield* Effect.result(
      Schema.decodeUnknownEffect(schema)(result),
    );
    retain(line, error || decoded._tag === "Success" ? "decoded" : "unknown");
    if (typeof id === "number") {
      if (error) {
        if (starting?.id === id) starting = undefined;
        active?.items.reject(id);
        if (remembered) receipts.reject(remembered.deliveryId);
      } else if (method === "turn/start" && decoded._tag === "Success") {
        const { turn } = decoded.success as typeof TurnReply.Type;
        if (starting?.id === id) {
          begin(turn.id);
          starting = undefined;
        }
        if (
          active?.id === turn.id &&
          active.startId === id &&
          turn.status !== "inProgress"
        )
          finishTurn(turn);
      }
    }
    if (
      !error &&
      decoded._tag === "Success" &&
      (method === "thread/start" || method === "thread/resume")
    ) {
      const { thread } = decoded.success as typeof ThreadReply.Type;
      if (!("checkpoint" in spec) || thread.id === spec.checkpoint)
        installThread(thread);
    }
    return transport.settle(id, result, error);
  });

  function resolveServerPrompt(requestId: RpcId, threadId: string) {
    const prompt_id = promptId(requestId);
    const prompt = prompts.get(prompt_id);
    if (prompt?.wire.params.threadId !== threadId || !prompts.delete(prompt_id))
      return;
    durable(
      {
        kind: "prompt.settled",
        body: {
          prompt_id,
          by: { kind: "agent", id: "codex" },
          answer: { type: "cancel" },
        },
      },
      prompt.turn,
    );
  }

  function indexSpawn(item: { receiverThreadIds: readonly string[] }) {
    for (const threadId of item.receiverThreadIds) subThreads.add(threadId);
  }

  function trackItem(
    threadId: string,
    item: Extract<
      typeof Notification.Type,
      { method: "item/completed" }
    >["params"]["item"],
  ) {
    if (item.type === "collabAgentToolCall") indexSpawn(item);
    if (item.type === "fileChange") {
      const paths = item.changes.flatMap((change) =>
        typeof change.path === "string" ? [change.path] : [],
      );
      fileChanges.set(JSON.stringify([threadId, item.id]), paths);
    }
  }

  const receive = Effect.fn("app-server.receive")(function* (
    frame: ProviderFrame,
  ) {
    const { line, base64Fragment } = frame;
    const turn = active;
    if (base64Fragment) return retain(line, "unknown", base64Fragment);
    const decodedRpc = yield* Effect.result(
      Schema.decodeUnknownEffect(RpcLine)(line),
    );
    if (decodedRpc._tag === "Failure") return retain(line, "unknown");
    const { id, method, params, result, error } = decodedRpc.success;
    if (id !== undefined) {
      return yield* method
        ? receivePrompt(line, id, method, params)
        : receiveResponse(line, id, result, error);
    }
    const decoded = yield* Effect.result(
      Schema.decodeUnknownEffect(Notification)({ method, params }),
    );
    if (decoded._tag === "Failure") return retain(line, "unknown");
    const event = decoded.success;
    if (event.method === "thread/started") {
      const parent = spawnParent(event.params.thread.source);
      if (parent && mapsToRun(parent)) subThreads.add(event.params.thread.id);
      return retain(
        line,
        mapsToRun(event.params.thread.id) ? "decoded" : "replay",
      );
    }
    if (event.params.threadId !== checkpoint) {
      if (subThreads.has(event.params.threadId)) {
        if (
          event.method === "item/started" ||
          event.method === "item/updated" ||
          event.method === "item/completed"
        ) {
          trackItem(event.params.threadId, event.params.item);
          return retain(line, "decoded");
        }
        if (event.method === "serverRequest/resolved") {
          resolveServerPrompt(event.params.requestId, event.params.threadId);
          return retain(line, "decoded");
        }
      }
      return retain(line, "replay");
    }
    if (
      ("turnId" in event.params && event.params.turnId !== turn?.id) ||
      (event.method === "turn/started" &&
        (completed.has(event.params.turn.id) ||
          (!starting &&
            !unlocatedTurn &&
            event.params.turn.id !== turn?.id))) ||
      (event.method === "turn/completed" && event.params.turn.id !== turn?.id)
    ) {
      return retain(line, "replay");
    }
    retain(line, "decoded");
    switch (event.method) {
      case "thread/status/changed":
        if (event.params.status.type === "idle") unlocatedTurn = false;
        durable(
          { kind: "context", body: { data: { status: event.params.status } } },
          turn?.id ?? null,
        );
        break;
      case "thread/name/updated":
        durable(
          {
            kind: "context",
            body: { data: { name: event.params.threadName } },
          },
          turn?.id ?? null,
        );
        break;
      case "turn/started":
        begin(event.params.turn.id);
        break;
      case "turn/completed":
        finishTurn(event.params.turn);
        break;
      case "item/updated":
        trackItem(event.params.threadId, event.params.item);
        break;
      case "item/started":
      case "item/completed": {
        const item = event.params.item;
        trackItem(event.params.threadId, item);
        if (
          event.method === "item/completed" &&
          item.type === "userMessage" &&
          turn &&
          checkpoint
        ) {
          const thread = checkpoint;
          const acceptance = receipts.observe(
            () => thread,
            turn.id,
            item.id,
            item.clientId,
          );
          if (acceptance)
            projection.push(
              acceptance.pipe(
                Effect.flatMap((receipt) =>
                  receipt
                    ? canonical({ kind: "receipt", body: receipt }, turn.id)
                    : Effect.void,
                ),
              ),
            );
        }
        turn?.items.project(
          event.params.item,
          event.method === "item/completed",
        );
        break;
      }
      case "item/agentMessage/delta":
        turn?.items.assistantDelta(event.params.itemId, event.params.delta);
        break;
      case "item/commandExecution/outputDelta":
      case "item/fileChange/outputDelta":
        turn?.items.outputDelta(event.params.itemId, event.params.delta);
        break;
      case "serverRequest/resolved":
        resolveServerPrompt(event.params.requestId, event.params.threadId);
        break;
    }
  });

  const projector = yield* start(
    Effect.fn("app-server.project-frame")(function* (frame) {
      projection = [];
      const acknowledge = yield* receive(frame);
      const work = project(projection);
      projection = [];
      return { work, acknowledge: acknowledge ?? Effect.void };
    }),
    (reason) => {
      projection = [];
      finish(reason);
      prompts.clear();
      return project(projection);
    },
  );

  const roundTrip = Effect.fn("app-server.round-trip")(function* (
    method: string,
    params: object,
  ) {
    return yield* awaitReply(yield* transport.request(method, params), method);
  });

  const checkApprovalHooks = () =>
    inspectApprovalHooks(roundTrip, spec.cwd, hook !== undefined);

  const { thread } = yield* establish(
    projector,
    Effect.gen(function* () {
      const initialized = yield* roundTrip("initialize", {
        clientInfo: {
          name: "codecast",
          title: "Codecast Daemon",
          version: "1.0.0",
        },
        capabilities: { experimentalApi: true },
      }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Initialize)),
        Effect.mapError((cause) =>
          processError(
            "initialize-failed",
            cause instanceof AdapterError
              ? cause.message
              : "Invalid app-server initialize response",
            cause,
          ),
        ),
      );
      const reportedVersion = initialized.userAgent.match(
        /\/v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?:\s|$)/u,
      )?.[1];
      const verdict = reportedVersion
        ? checkProviderVersion("codex", reportedVersion)
        : "unparseable";
      if (verdict !== "supported") {
        return yield* processError(
          "agent-version",
          verdict === "too-old"
            ? `Codex app-server ${reportedVersion} is below the minimum supported version ${MIN_PROVIDER_VERSIONS.codex}`
            : verdict === "too-new"
              ? `Codex app-server ${reportedVersion} is at or above unsupported major version ${MAX_EXCLUSIVE_PROVIDER_VERSIONS.codex}`
              : `Codex app-server did not report a valid version (minimum ${MIN_PROVIDER_VERSIONS.codex})`,
        );
      }
      yield* transport
        .write(() => {
          const error = incoming.error();
          return error
            ? Result.fail(error)
            : Result.succeed([{ method: "initialized" }]);
        })
        .pipe(Effect.raceFirst(incoming.stopped));
      const refusal = yield* checkApprovalHooks();
      if (refusal)
        return yield* processError("foreign-permission-hook", refusal);
      const resuming = "checkpoint" in spec;
      const effectiveSettings = {
        ...settings,
        sandbox: "read-only",
        approvalPolicy,
        approvalsReviewer: "user",
        config: { ...settings.config, web_search: "disabled" },
      };
      const thread = yield* roundTrip(
        resuming ? "thread/resume" : "thread/start",
        {
          ...effectiveSettings,
          cwd: spec.cwd,
          ...(resuming ? { threadId: spec.checkpoint } : {}),
        },
      ).pipe(
        Effect.flatMap((reply) =>
          Schema.decodeUnknownEffect(ThreadReply)(reply).pipe(
            Effect.mapError((cause) =>
              processError(
                "invalid-thread",
                "Invalid app-server thread response",
                cause,
              ),
            ),
          ),
        ),
      );
      if (resuming && thread.thread.id !== spec.checkpoint)
        return yield* processError(
          "checkpoint-mismatch",
          "Codex app-server resumed a different thread",
        );
      return thread;
    }),
  );
  const threadId = thread.id;

  const steer = Effect.fn("app-server.steer")(function* (
    request: SteerRequest,
  ): Effect.fn.Return<DeliveryOutcome> {
    if (hookRefused) return refused("foreign-permission-hook", hookRefused);
    const preflight = checkTurn(request.expected, active?.id ?? null);
    if (preflight) return preflight;
    const replay = receipts.retry(request.delivery_id);
    if (replay) return replay;
    const stored = yield* Effect.result(
      receipts.find(threadId, request.delivery_id),
    );
    if (stored._tag === "Failure")
      return inDoubt("unknown", stored.failure.code, stored.failure.message);
    if (stored.success) return { status: "duplicate", receipt: stored.success };
    if (starting || unlocatedTurn)
      return inDoubt(
        "unknown",
        "turn-pending",
        "Codex has not identified the active turn",
      );
    if (!request.input.length)
      return refused("empty-input", "Codex prompt is empty");
    const input = wireInput(request.input);
    const turn = request.expected.turn;
    const method = turn ? "turn/steer" : "turn/start";
    if (!turn) {
      const refusal = yield* checkApprovalHooks();
      const afterCheck = checkTurn(request.expected, active?.id ?? null);
      if (afterCheck) return afterCheck;
      if (refusal) hookRefused = refusal;
      if (hookRefused) return refused("foreign-permission-hook", hookRefused);
    }
    const params = {
      threadId,
      input,
      ...(receipts.enabled
        ? { clientUserMessageId: deliveryClientId(request.delivery_id) }
        : {}),
    };
    const rpc = yield* transport.request(
      method,
      turn
        ? { ...params, expectedTurnId: turn }
        : {
            ...params,
            approvalPolicy,
            approvalsReviewer: "user",
            sandboxPolicy: { type: "readOnly", networkAccess: false },
          },
    );
    const result = yield* Effect.result(
      awaitReply<DeliveryOutcome>(
        rpc,
        turn ? "turn/steer" : "turn/start",
        () => {
          const rejected = checkTurn(request.expected, active?.id ?? null);
          if (rejected) return Result.fail(rejected);
          if (starting || unlocatedTurn)
            return Result.fail(
              inDoubt(
                "unknown",
                "turn-pending",
                "Codex has not identified the active turn",
              ),
            );
          const replay = receipts.reserve(request.delivery_id);
          if (replay) return Result.fail(replay);
          if (sentTurns.size >= rememberedRequests) {
            const oldest = sentTurns.keys().next().value;
            if (oldest !== undefined) sentTurns.delete(oldest);
          }
          sentTurns.set(rpc.id, { method, deliveryId: request.delivery_id });
          if (active) active.items.associate(rpc.id, request);
          else starting = { id: rpc.id, request };
          return Result.succeed(undefined);
        },
      ),
    );
    const receipt = yield* receipts
      .find(threadId, request.delivery_id)
      .pipe(Effect.catch(() => Effect.succeed(undefined)));
    const accepted = receipt && ({ status: "accepted", receipt } as const);
    if (result._tag === "Failure")
      return result.failure instanceof AdapterError
        ? (accepted ?? failedAction(result.failure))
        : result.failure;
    if (accepted) return accepted;
    if (turn) {
      const reply = yield* Effect.result(
        Schema.decodeUnknownEffect(SteerReply)(result.success),
      );
      if (reply._tag === "Failure" || reply.success.turnId !== turn)
        return inDoubt(
          "unknown",
          "invalid-steer",
          "Codex did not confirm the expected turn",
        );
    } else {
      const reply = yield* Effect.result(
        Schema.decodeUnknownEffect(TurnReply)(result.success),
      );
      if (reply._tag === "Failure")
        return inDoubt(
          "unknown",
          "invalid-start",
          "Codex did not identify the started turn",
        );
    }
    return receipts.enabled ? waitingReceipt : noReceipt;
  });

  const interrupt = Effect.fn("app-server.interrupt")(function* (
    request: InterruptRequest,
  ): Effect.fn.Return<ControlOutcome<"turn">> {
    const preflight = checkTurn(request.expected, active?.id ?? null);
    if (preflight) return preflight;
    const rpc = yield* transport.request("turn/interrupt", {
      threadId,
      turnId: request.expected.turn,
    });
    const result = yield* Effect.result(
      awaitReply<ControlOutcome<"turn">>(rpc, "turn/interrupt", () => {
        const rejected = checkTurn(request.expected, active?.id ?? null);
        return rejected ? Result.fail(rejected) : Result.succeed(undefined);
      }),
    );
    if (result._tag === "Failure")
      return result.failure instanceof AdapterError
        ? failedAction(result.failure)
        : result.failure;
    const ack = yield* Effect.result(
      Schema.decodeUnknownEffect(InterruptReply)(result.success),
    );
    return ack._tag === "Success"
      ? { status: "applied" }
      : inDoubt(
          "unknown",
          "invalid-interrupt",
          "Codex did not confirm interrupt",
        );
  });

  const checkLiveness = Effect.fn("app-server.check-liveness")(function* () {
    if (!active && !starting && !unlocatedTurn) return true;
    const response = yield* roundTrip("thread/read", {
      threadId,
      includeTurns: false,
    }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ThreadReply)),
      Effect.match({
        onFailure: () => false,
        onSuccess: ({ thread }) => thread.id === threadId,
      }),
      Effect.timeoutOrElse({
        duration: "5 seconds",
        orElse: () => Effect.succeed(false),
      }),
    );
    return response;
  });

  const answer = makeAnswer(prompts, (prompt, answer) =>
    prepareAnswer(prompt.wire, answer).pipe(
      Effect.map(
        (planned) =>
          planned && {
            wire: { id: prompt.id, result: planned.result },
            publicAnswer: planned.publicAnswer,
          },
      ),
    ),
  );

  return {
    mode: "own" as const,
    getCheckpoint: () => threadId,
    getProcessId: transport.getProcessId,
    checkLiveness,
    processGone: transport.processGone,
    terminate: transport.terminate,
    getUnknownPayloadCount,
    recoveredReceipts: receipts.recovered,
    getPendingPrompts: () =>
      [...prompts].map(([id, { turn }]) => ({ id, turn })),
    events: events.events,
    unsubscribe: events.unsubscribe,
    steer,
    interrupt,
    answer,
    close,
  };
});

import type { EdgeJson } from "@codecast/edge-contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { ProviderAdapterOptions } from "./options";
import type { RpcId } from "./provider-process";
import { pendingPromptLimit, type DurablePayload } from "./provider-events";
import { Prompt } from "./app-server-schema";
import { describePrompt, prepareAnswer } from "./app-server-prompts";

export type ServerPrompt = {
  id: RpcId;
  turn: string;
  wire: typeof Prompt.Type;
};

export function spawnParent(source: EdgeJson | undefined): string | undefined {
  if (!source || typeof source !== "object" || Array.isArray(source)) return;
  const agent = source.subAgent;
  if (!agent || typeof agent !== "object" || Array.isArray(agent)) return;
  const spawn = agent.thread_spawn;
  if (!spawn || typeof spawn !== "object" || Array.isArray(spawn)) return;
  return typeof spawn.parent_thread_id === "string"
    ? spawn.parent_thread_id
    : undefined;
}

export function appServerPromptReceiver(input: {
  options: ProviderAdapterOptions;
  retain: (
    line: string,
    classification: "decoded" | "replay" | "unknown",
  ) => void;
  respond: (message: object) => Effect.Effect<unknown>;
  enqueue: (effect: Effect.Effect<void>) => void;
  activeTurn: () => string | undefined;
  rootThread: () => string | undefined;
  mapsToRun: (thread: string) => boolean;
  promptId: (id: RpcId) => string;
  fileChanges: ReadonlyMap<string, readonly string[]>;
  appServerBoot: string;
  prompts: Map<string, ServerPrompt>;
  durable: (event: DurablePayload, turn: string | null) => void;
}) {
  const {
    options,
    retain,
    respond,
    enqueue,
    activeTurn,
    rootThread,
    mapsToRun,
    promptId,
    fileChanges,
    appServerBoot,
    prompts,
    durable,
  } = input;
  function rejectRequest(id: RpcId, code: number, message: string) {
    enqueue(respond({ id, error: { code, message } }).pipe(Effect.asVoid));
  }

  return Effect.fn("app-server.prompt")(function* (
    line: string,
    id: RpcId,
    method: string,
    params: unknown,
  ) {
    if (method === "item/tool/call") {
      retain(line, "decoded");
      enqueue(
        respond({ id, result: { success: false, contentItems: [] } }).pipe(
          Effect.asVoid,
        ),
      );
      return;
    }
    const parsed = yield* Effect.result(
      Schema.decodeUnknownEffect(Prompt)({ method, params }),
    );
    if (parsed._tag === "Failure") {
      retain(line, "unknown");
      rejectRequest(id, -32601, "Unsupported app-server client request");
      return;
    }
    const wire = parsed.success;
    const turn = activeTurn();
    const isRoot = wire.params.threadId === rootThread();
    if (
      !mapsToRun(wire.params.threadId) ||
      (turn &&
        isRoot &&
        wire.params.turnId != null &&
        wire.params.turnId !== turn)
    ) {
      retain(line, "replay");
      rejectRequest(id, -32602, "Prompt does not belong to the active turn");
      return;
    }
    const key = promptId(id);
    const scope = wire.params;
    const requestKey =
      wire.method === "item/commandExecution/requestApproval" ||
      wire.method === "item/fileChange/requestApproval"
        ? `codex:${scope.threadId}:${scope.turnId}:${scope.itemId}:${"approvalId" in scope ? (scope.approvalId ?? "") : ""}`
        : `codex-rpc:${scope.threadId}:${appServerBoot}:${id}`;
    const events = describePrompt(wire, key);
    const opened = events[0];
    const details = {
      promptId: key,
      requestKey,
      method,
      params: scope,
      rawInput: params,
      filePaths:
        fileChanges.get(JSON.stringify([scope.threadId, scope.itemId])) ?? [],
      summary:
        opened?.kind === "prompt.opened" ? (opened.body.summary ?? "") : "",
    };
    if (!turn) {
      retain(line, "decoded");
      const prepared = yield* prepareAnswer(wire, { type: "deny" });
      if (prepared)
        enqueue(respond({ id, result: prepared.result }).pipe(Effect.asVoid));
      else
        rejectRequest(id, -32602, "Prompt does not belong to the active turn");
      if (options.onNoOpenTurnPrompt) {
        enqueue(
          Effect.promise(async () => {
            await options.onNoOpenTurnPrompt?.(details);
          }).pipe(Effect.ignoreCause),
        );
      }
      return;
    }
    retain(line, "decoded");
    if (prompts.has(key)) return;
    if (prompts.size >= pendingPromptLimit) {
      rejectRequest(id, -32000, "Too many pending app-server prompts");
      return;
    }
    prompts.set(key, { id, turn, wire });
    if (options.onAppServerPrompt)
      enqueue(Effect.sync(() => options.onAppServerPrompt?.(details)));
    for (const event of events) durable(event, turn);
  });
}

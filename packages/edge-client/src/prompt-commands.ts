import {
  EDGE_PROTOCOL_VERSION,
  type CommandsNextResponse,
  type CommandsResultRequest,
  type EdgeJson,
} from "@codecast/edge-contract";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import { EdgeClient, type EdgeError } from "./effect";
import type {
  PromptAnswerDispatch,
  PromptAnswerOutcome,
  PromptCommandPumpOptions,
} from "./types";

const MAX_TRACKED_ENTRIES = 1024;
const DEFAULT_FALLBACK_POLL_MS = 2_000;
const DEFAULT_MAX_COMMANDS_PER_DRAIN = 64;

type CommandPayload = Extract<CommandsNextResponse, { status: "command" }>;

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.has(key)) map.delete(key);
  while (map.size >= MAX_TRACKED_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, value);
}

function addBoundedSet<K>(set: Set<K>, key: K): void {
  if (set.has(key)) set.delete(key);
  while (set.size >= MAX_TRACKED_ENTRIES) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
  set.add(key);
}

function parsePromptAnswerArgs(args: EdgeJson): {
  readonly by: PromptAnswerDispatch["by"];
  readonly answer: EdgeJson;
} | null {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return null;
  }
  if (!Object.hasOwn(args, "by") || !Object.hasOwn(args, "answer")) {
    return null;
  }
  const by = args.by;
  if (by === null || typeof by !== "object" || Array.isArray(by)) {
    return null;
  }
  const kind = by.kind;
  const id = by.id;
  if (
    (kind !== "person" && kind !== "agent") ||
    typeof id !== "string" ||
    id.length === 0
  ) {
    return null;
  }
  return { by: { kind, id }, answer: args.answer };
}

function promptLedgerKey(
  session: string,
  run: number,
  fencingToken: string,
  promptId: string,
): string {
  return JSON.stringify([session, run, fencingToken, promptId]);
}

function mapOutcomeToResult(
  base: {
    readonly v: typeof EDGE_PROTOCOL_VERSION;
    readonly machine: string;
    readonly boot: string;
    readonly command_id: string;
    readonly claim: NonNullable<CommandPayload["claim"]>;
  },
  outcome: PromptAnswerOutcome,
): CommandsResultRequest {
  switch (outcome.status) {
    case "applied":
      return {
        ...base,
        outcome: "completed",
        output: { status: "applied" },
      };
    case "in-doubt":
      if (outcome.reason === "best-effort") {
        return {
          ...base,
          outcome: "completed",
          output: {
            status: outcome.status,
            reason: outcome.reason,
            code: outcome.code,
          },
        };
      }
      return {
        ...base,
        outcome: "failed",
        output: {
          status: outcome.status,
          reason: outcome.reason,
          code: outcome.code,
          message: outcome.message,
        },
      };
    case "stale":
      return {
        ...base,
        outcome: "stale",
        observed: outcome.observed,
      };
    case "closed":
      return {
        ...base,
        outcome: "stale",
        observed: { kind: "prompt", run: null, prompt_id: null },
      };
    case "unsupported":
      return {
        ...base,
        outcome: "unsupported",
        output: { requires: outcome.requires },
      };
    case "refused":
      return {
        ...base,
        outcome: "failed",
        output: {
          status: "refused",
          code: outcome.code,
          message: outcome.message,
        },
      };
  }
}

export class PromptCommandPump extends Context.Service<
  PromptCommandPump,
  {
    readonly drainOnce: () => Effect.Effect<
      { readonly processed: number },
      EdgeError
    >;
    readonly wake: () => Effect.Effect<void>;
    readonly notifyPromptState: (hasOpen: boolean) => Effect.Effect<void>;
  }
>()("@codecast/edge-client/PromptCommandPump") {
  static layer(options: PromptCommandPumpOptions) {
    const fallbackPollMs = options.fallbackPollMs ?? DEFAULT_FALLBACK_POLL_MS;
    const maxCommandsPerDrain =
      options.maxCommandsPerDrain ?? DEFAULT_MAX_COMMANDS_PER_DRAIN;

    return Layer.effect(
      PromptCommandPump,
      Effect.gen(function* () {
        const edge = yield* EdgeClient;
        const lock = Semaphore.makeUnsafe(1);
        const pendingResults = new Map<string, CommandsResultRequest>();
        const appliedPrompts = new Set<string>();
        let hasOpenPrompts = options.target.hasOpenPrompts?.() ?? false;
        let wakeRequested = false;
        let wakeDeferred = Deferred.makeUnsafe<void>();

        const signalWake = Effect.suspend(() => {
          const current = wakeDeferred;
          return Deferred.succeed(current, undefined).pipe(Effect.asVoid);
        });

        const executeCommand = Effect.fn("promptCommandPump.executeCommand")(
          function* (
            command: CommandPayload,
          ): Effect.fn.Return<CommandsResultRequest> {
            const cached = pendingResults.get(command.command_id);
            if (cached) return cached;

            const base = {
              v: EDGE_PROTOCOL_VERSION as typeof EDGE_PROTOCOL_VERSION,
              machine: options.machine,
              boot: options.boot,
              command_id: command.command_id,
              ...(command.claim ? { claim: command.claim } : {}),
            };

            if (command.name !== "prompt_answer") {
              return {
                ...base,
                outcome: "unsupported",
                output: { name: command.name },
              };
            }

            const { claim, expected } = command;
            const parsedArgs = parsePromptAnswerArgs(command.args);
            if (
              !claim ||
              !expected ||
              expected.kind !== "prompt" ||
              expected.run !== claim.run ||
              !parsedArgs
            ) {
              return {
                ...base,
                outcome: "failed",
                output: { code: "invalid_prompt_answer_command" },
              };
            }

            const claimBase = {
              v: EDGE_PROTOCOL_VERSION as typeof EDGE_PROTOCOL_VERSION,
              machine: options.machine,
              boot: options.boot,
              command_id: command.command_id,
              claim,
            };

            const snapshot = options.target.inspect(claim.session, claim.run);
            const observed = {
              kind: "prompt" as const,
              run: snapshot?.run ?? null,
              prompt_id: snapshot?.openPromptIds.at(-1) ?? null,
            };

            const ledgerKey = promptLedgerKey(
              claim.session,
              claim.run,
              claim.fencing_token,
              expected.prompt_id,
            );

            if (
              appliedPrompts.has(ledgerKey) ||
              !snapshot ||
              snapshot.run !== claim.run ||
              snapshot.fencing_token !== claim.fencing_token ||
              !snapshot.openPromptIds.includes(expected.prompt_id)
            ) {
              return {
                ...claimBase,
                outcome: "stale",
                observed,
              };
            }

            addBoundedSet(appliedPrompts, ledgerKey);

            const dispatch: PromptAnswerDispatch = {
              expected: {
                run: claim.run,
                fencing_token: claim.fencing_token,
                prompt_id: expected.prompt_id,
              },
              by: parsedArgs.by,
              answer: parsedArgs.answer,
            };

            const outcome = yield* Effect.tryPromise({
              try: (signal) =>
                options.target.answer(claim.session, dispatch, signal),
              catch: (error): PromptAnswerOutcome => ({
                status: "in-doubt",
                reason: "unknown",
                code: "answer_threw",
                message: error instanceof Error ? error.message : String(error),
              }),
            }).pipe(Effect.catch((fallback) => Effect.succeed(fallback)));

            return mapOutcomeToResult(claimBase, outcome);
          },
        );

        const drainOnce = Effect.fn("promptCommandPump.drainOnce")(
          function* () {
            return yield* lock.withPermit(
              Effect.gen(function* () {
                let processed = 0;
                for (let index = 0; index < maxCommandsPerDrain; index += 1) {
                  const startedAt =
                    Number(yield* Clock.monotonicTimeNanos) / 1_000_000;
                  const next = yield* edge.commandsNext({
                    v: EDGE_PROTOCOL_VERSION,
                    machine: options.machine,
                    boot: options.boot,
                  });
                  if (next.status === "empty") {
                    pendingResults.clear();
                    break;
                  }

                  const resultRequest = yield* executeCommand(next);
                  setBoundedMap(pendingResults, next.command_id, resultRequest);

                  const settled = yield* Effect.result(
                    edge.commandsResult(resultRequest),
                  );
                  if (settled._tag === "Failure") {
                    if (settled.failure._tag === "EdgeRejected") {
                      pendingResults.delete(next.command_id);
                    }
                    return yield* settled.failure;
                  }
                  pendingResults.delete(next.command_id);
                  processed += 1;

                  if (
                    options.onLatency &&
                    next.claim &&
                    next.expected?.kind === "prompt"
                  ) {
                    const finishedAt =
                      Number(yield* Clock.monotonicTimeNanos) / 1_000_000;
                    options.onLatency({
                      command_id: next.command_id,
                      session: next.claim.session,
                      prompt_id: next.expected.prompt_id,
                      outcome: resultRequest.outcome,
                      duration_ms: Math.max(0, finishedAt - startedAt),
                    });
                  }
                }
                return { processed };
              }),
            );
          },
        );

        const wake = Effect.fn("promptCommandPump.wake")(function* () {
          wakeRequested = true;
          yield* signalWake;
        });

        const notifyPromptState = Effect.fn(
          "promptCommandPump.notifyPromptState",
        )(function* (hasOpen: boolean) {
          const changed = hasOpenPrompts !== hasOpen;
          hasOpenPrompts = hasOpen;
          if (hasOpen) wakeRequested = true;
          if (changed || hasOpen) yield* signalWake;
        });

        const shouldPoll = () =>
          pendingResults.size > 0 ||
          (options.target.hasOpenPrompts
            ? options.target.hasOpenPrompts()
            : hasOpenPrompts);

        yield* Effect.forkScoped(
          Effect.forever(
            Effect.gen(function* () {
              const current = wakeDeferred;
              const wait = Deferred.await(current);
              let timedOut = false;
              if (shouldPoll()) {
                const outcome = yield* wait.pipe(
                  Effect.timeoutOption(fallbackPollMs),
                );
                timedOut = outcome._tag === "None";
              } else {
                yield* wait;
              }
              if (wakeDeferred === current) {
                wakeDeferred = Deferred.makeUnsafe<void>();
              }
              if (!wakeRequested && (!timedOut || !shouldPoll())) return;
              wakeRequested = false;
              yield* drainOnce().pipe(
                Effect.catch((error) =>
                  Effect.sync(() => {
                    options.log?.(
                      `[prompt-command-pump] drain failed (${error._tag}): ${String(error)}`,
                    );
                  }),
                ),
              );
            }),
          ),
          { startImmediately: true },
        );

        return PromptCommandPump.of({
          drainOnce,
          wake,
          notifyPromptState,
        });
      }),
    );
  }
}

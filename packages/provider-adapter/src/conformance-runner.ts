import { makeFacade } from "@codecast/effect-kit/effect";
import type {
  DeliveryReceiptJournal,
  DeliveryReceiptRecord,
  ProviderIdentity,
  StartSpec,
} from "@codecast/provider-contract";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import {
  conformanceExitCode,
  conformanceScenarios,
  liveOptedIn,
  liveOptInVariable,
  type ConformanceAdapter,
  type ConformanceOptions,
  type ConformanceReport,
  type ConformanceScenario,
  type ConformanceTarget,
  type ScenarioResult,
} from "./conformance";
import {
  clip,
  failed,
  parseVersion,
  ScenarioUncheckable,
  type ScenarioProblem,
} from "./conformance-classify";
import {
  openSession,
  problemFrom,
  type SessionContext,
  type SessionHandle,
  type TurnRecord,
} from "./conformance-session";
import { providerOffer, type ProviderAdapterOptions } from "./options";
import { isSupportedProviderVersion } from "./version";

const completedReasons = new Set(["completed", "end_turn"]);
const interruptedReasons = new Set(["interrupted", "cancelled"]);
const stickyReasons = new Set([
  "binary-missing",
  "unsupported-version",
  "foreign-permission-hook",
  "unauthenticated",
  "quota",
]);
const agents = { claude: "claude", codex: "codex", acp: "grok" } as const;

export async function runConformance(
  options: ConformanceOptions,
  signal?: AbortSignal,
): Promise<ConformanceReport> {
  const facade = makeFacade(Layer.empty);
  try {
    return await facade.run(conformance(options), signal);
  } finally {
    await facade.dispose();
  }
}

function memoryJournal(): DeliveryReceiptJournal {
  const saved = new Map<string, DeliveryReceiptRecord[]>();
  const key = (session: string, checkpoint: string) =>
    `${session}\u0000${checkpoint}`;
  return {
    read: async (session, checkpoint) =>
      saved.get(key(session, checkpoint)) ?? [],
    find: async (session, checkpoint, deliveryId) =>
      saved
        .get(key(session, checkpoint))
        ?.find((record) => record.delivery_id === deliveryId),
    record: async (session, checkpoint, receipt) => {
      saved.set(key(session, checkpoint), [
        ...(saved.get(key(session, checkpoint)) ?? []),
        receipt,
      ]);
    },
    forget: async (session, checkpoint, deliveryId) => {
      saved.set(
        key(session, checkpoint),
        (saved.get(key(session, checkpoint)) ?? []).filter(
          (record) => record.delivery_id !== deliveryId,
        ),
      );
    },
  };
}

function adapterCommand(target: ConformanceTarget): [string, ...string[]] {
  const [binary, ...rest] = target.executable;
  if (target.adapter === "codex") return [binary, ...rest, "app-server"];
  if (target.adapter === "acp") return [binary, ...rest, "agent", "stdio"];
  return [binary, ...rest];
}

const probeTarget = Effect.fn("conformance.probe-target")(function* (
  target: ConformanceTarget,
  env: ConformanceOptions["env"],
  timeoutMs: number,
): Effect.fn.Return<ProviderIdentity, ScenarioUncheckable> {
  const [binary] = target.executable;
  const found = binary.includes("/")
    ? existsSync(binary)
    : Bun.which(binary, { PATH: env.PATH ?? "" }) !== null;
  if (!found)
    return yield* new ScenarioUncheckable({
      reason: "binary-missing",
      detail: `${binary} was not found on PATH`,
    });
  const output = yield* Effect.tryPromise({
    try: async (signal) => {
      const child = Bun.spawn([...target.executable, "--version"], {
        env: { ...env },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        signal,
      });
      const [stdout, stderr] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      await child.exited;
      return `${stdout}\n${stderr}`;
    },
    catch: (cause) =>
      new ScenarioUncheckable({
        reason: "binary-missing",
        detail: `Could not run ${binary} --version: ${String(cause)}`,
      }),
  }).pipe(
    Effect.timeoutOrElse({
      duration: timeoutMs,
      orElse: () =>
        Effect.fail(
          new ScenarioUncheckable({
            reason: "unsupported-version",
            detail: `${binary} --version did not answer in ${timeoutMs} ms`,
          }),
        ),
    }),
  );
  const version = parseVersion(output);
  const agent = agents[target.adapter];
  if (!version || !isSupportedProviderVersion(agent, version))
    return yield* new ScenarioUncheckable({
      reason: "unsupported-version",
      detail: version
        ? `${agent} ${version} is outside the range that the adapter supports`
        : `${binary} --version printed no version: ${clip(output)}`,
    });
  return { agent, version };
});

const checkCompleted = (
  context: SessionContext,
  turn: TurnRecord,
  label: string,
) =>
  Effect.gen(function* () {
    if (!turn.started)
      return yield* failed(
        "no-turn-start",
        `The ${label} turn ended without a turn.started event`,
      );
    if (!completedReasons.has(turn.reason))
      return yield* problemFrom(
        context,
        "turn-not-completed",
        `The ${label} turn ended with "${turn.reason}"`,
      );
    if (!turn.text.trim())
      return yield* failed(
        "no-assistant-message",
        `The ${label} turn produced no assistant message`,
      );
  });

const recallsWord = (turn: TurnRecord, word: string) =>
  turn.text.includes(word)
    ? Effect.void
    : Effect.fail(
        failed(
          "context-lost",
          `The reply did not contain the code word ${word}: ${turn.text}`,
        ),
      );

const runTarget = Effect.fn("conformance.run-target")(function* (
  target: ConformanceTarget,
  selected: readonly ConformanceScenario[],
  options: ConformanceOptions,
  record: (result: ScenarioResult) => void,
) {
  const turnTimeoutMs = options.turnTimeoutMs ?? 180_000;
  const cleanupTimeoutMs = options.cleanupTimeoutMs ?? 10_000;
  const startedAt = performance.now();
  const identity = yield* Effect.result(
    probeTarget(target, options.env, cleanupTimeoutMs * 2),
  );
  if (identity._tag === "Failure") {
    for (const scenario of selected)
      record({
        adapter: target.adapter,
        scenario,
        verdict: "uncheckable",
        reason: identity.failure.reason,
        detail: identity.failure.detail,
        durationMs: Math.round(performance.now() - startedAt),
      });
    return;
  }
  const diagnostics: string[] = [];
  const adapterOptions: ProviderAdapterOptions = {
    provider: identity.success,
    command: adapterCommand(target),
    env: { ...options.env },
    receiptJournal: memoryJournal(),
    retainRaw: () => {},
    onStderr: (text) => {
      if (diagnostics.length < 200) diagnostics.push(text);
    },
  };
  const receiptsOffered =
    providerOffer(adapterOptions).capabilities.includes("receipts");
  const context: SessionContext = {
    options: adapterOptions,
    diagnostics,
    turnTimeoutMs,
    cleanupTimeoutMs,
  };
  const root = join(options.workRoot, target.adapter);
  mkdirSync(root, { recursive: true });
  const session = `harness-conformance-${target.adapter}-${crypto.randomUUID()}`;
  const spec = (directory: string, run: number): StartSpec => ({
    session,
    run,
    afterSeq: 0,
    cwd: directory,
    fencing_token: `harness-conformance-${run}`,
    ...(target.model ? { options: { model: target.model } } : {}),
  });
  let runs = 0;
  const workspace = (name: string) => mkdtempSync(join(root, `${name}-`));
  const acquire = (directory: string) =>
    Effect.acquireRelease(
      openSession(context, spec(directory, ++runs)),
      (handle) => handle.release,
    );

  let conversation:
    | { handle: SessionHandle; word: string; directory: string }
    | undefined;
  let conversationProblem: ScenarioProblem | undefined;
  const codeWord = () => `ORCHID-${Math.floor(1000 + Math.random() * 9000)}`;

  const ensureConversation = Effect.gen(function* () {
    if (conversation) return conversation;
    if (conversationProblem) return yield* Effect.fail(conversationProblem);
    const directory = workspace("conversation");
    const opened = yield* Effect.result(
      openSession(context, spec(directory, ++runs)),
    );
    if (opened._tag === "Failure") {
      conversationProblem = opened.failure;
      return yield* Effect.fail(opened.failure);
    }
    const handle = opened.success;
    const word = codeWord();
    const checked = yield* Effect.result(
      Effect.gen(function* () {
        const turn = yield* handle.turn(
          `Remember this code word for later: ${word}. Do not use any tools. Reply with only the word READY.`,
        );
        yield* checkCompleted(context, turn, "first");
        if (
          receiptsOffered &&
          turn.delivery !== "accepted" &&
          !turn.receipts.includes(turn.deliveryId)
        )
          return yield* failed(
            "no-receipt",
            "The adapter offers receipts but emitted no receipt for the first prompt",
          );
      }).pipe(Effect.onInterrupt(() => handle.release)),
    );
    if (checked._tag === "Failure") {
      conversationProblem = checked.failure;
      yield* handle.release;
      return yield* Effect.fail(checked.failure);
    }
    conversation = { handle, word, directory };
    return conversation;
  });

  const askWord =
    "What is the code word that I asked you to remember? Do not use any tools. Reply with only the code word.";

  const scenarios: Record<
    ConformanceScenario,
    Effect.Effect<string, ScenarioProblem, Scope.Scope>
  > = {
    start: ensureConversation.pipe(
      Effect.as(
        receiptsOffered
          ? "Started a session and completed a turn with a receipt"
          : "Started a session and completed a turn",
      ),
    ),
    resume: Effect.gen(function* () {
      const { handle, word } = yield* ensureConversation;
      const turn = yield* handle.turn(askWord);
      yield* checkCompleted(context, turn, "follow-up");
      yield* recallsWord(turn, word);
      return "The live session recalled the code word";
    }),
    "restart-resume": Effect.gen(function* () {
      const { handle, word, directory } = yield* ensureConversation;
      const checkpoint = handle.checkpoint();
      const closed = yield* handle.close();
      conversation = undefined;
      conversationProblem = failed(
        "restarted",
        "The first session was closed by the restart-resume scenario",
      );
      if (!closed.gone)
        return yield* failed(
          "process-hung",
          "The provider process stayed alive after close",
        );
      const resumed = yield* Effect.acquireRelease(
        openSession(context, { ...spec(directory, ++runs), checkpoint }),
        (next) => next.release,
      );
      const turn = yield* resumed.turn(askWord);
      yield* checkCompleted(context, turn, "resumed");
      yield* recallsWord(turn, word);
      const stopped = yield* resumed.close();
      if (!stopped.gone)
        return yield* failed(
          "process-hung",
          "The resumed provider process stayed alive after close",
        );
      return "A fresh adapter process resumed the checkpoint and recalled the code word";
    }),
    cancel: Effect.gen(function* () {
      const handle = yield* acquire(workspace("cancel"));
      const sent = yield* handle.send(
        "Count from 1 to 400. Write each number on its own line followed by one short sentence about that number. Do not use any tools.",
      );
      const turn = yield* handle.awaitStart("the cancel turn to start");
      if (turn === null)
        return yield* failed("no-turn-id", "The turn started without an ID");
      yield* Effect.sleep(Math.min(1_500, Math.round(turnTimeoutMs / 20)));
      const outcome = yield* handle.interrupt(turn);
      if (outcome.status !== "applied" && outcome.status !== "in-doubt")
        return yield* problemFrom(
          context,
          "interrupt-rejected",
          `The adapter rejected the interrupt: ${JSON.stringify(outcome)}`,
        );
      const ended = yield* handle
        .finishTurn(sent, { turn, started: true }, cleanupTimeoutMs * 3)
        .pipe(
          Effect.mapError((problem) =>
            problem._tag === "ScenarioFailed" && problem.reason === "timeout"
              ? failed(
                  "cancel-hung",
                  "The turn did not end after the interrupt",
                )
              : problem,
          ),
        );
      if (!interruptedReasons.has(ended.reason))
        return yield* failed(
          "cancel-not-terminal",
          `The interrupted turn ended with "${ended.reason}"`,
        );
      const closed = yield* handle.close();
      if (!closed.gone)
        return yield* failed(
          "process-hung",
          "The provider process stayed alive after close",
        );
      return `The interrupted turn ended with "${ended.reason}" and the process stopped`;
    }),
    "enforced-allow": enforced("allow"),
    "enforced-deny": enforced("deny"),
  };

  function enforced(decision: "allow" | "deny") {
    return Effect.gen(function* () {
      const directory = workspace(`enforced-${decision}`);
      const file = join(directory, `conformance-${decision}.txt`);
      const word = codeWord();
      const handle = yield* acquire(directory);
      const turn = yield* handle.turn(
        `Create a file named ${basename(file)} in the current working directory that contains exactly this text: ${word}. Use your file writing tool, or a shell command if you have no file writing tool. Do not ask for confirmation in text. If the action is denied, do not try again. After the attempt, reply with the word DONE.`,
        () => ({ type: decision }),
      );
      const closed = yield* handle.close();
      const exists = existsSync(file);
      const written = exists && readFileSync(file, "utf8").includes(word);
      const permissions = turn.prompts.filter(
        (prompt) => prompt.kind === "permission",
      );
      if (permissions.length === 0)
        return yield* exists
          ? Effect.fail(
              failed(
                "enforcement-bypassed",
                "The provider wrote the file without a permission prompt",
              ),
            )
          : Effect.fail(
              problemFrom(
                context,
                "no-prompt",
                `The provider opened no permission prompt; the turn ended with "${turn.reason}"`,
                turn.text,
              ),
            );
      if (decision === "deny" && exists)
        return yield* failed(
          "denied-action-ran",
          "The provider wrote the file after the prompt was denied",
        );
      if (decision === "allow" && !written)
        return yield* problemFrom(
          context,
          "allowed-action-missing",
          `The file is missing after the prompt was allowed; the turn ended with "${turn.reason}"`,
          turn.text,
        );
      if (!closed.gone)
        return yield* failed(
          "process-hung",
          "The provider process stayed alive after close",
        );
      return decision === "allow"
        ? `Allowed ${permissions.length} permission prompt(s) and the file was written`
        : `Denied ${permissions.length} permission prompt(s) and no file was written`;
    });
  }

  let sticky: ScenarioUncheckable | undefined;
  const budget = turnTimeoutMs * 3 + cleanupTimeoutMs * 4;
  yield* Effect.ensuring(
    Effect.forEach(
      selected,
      (scenario) =>
        Effect.gen(function* () {
          const began = performance.now();
          diagnostics.length = 0;
          const outcome = sticky
            ? { _tag: "Failure" as const, failure: sticky }
            : yield* Effect.result(
                Effect.scoped(scenarios[scenario]).pipe(
                  Effect.timeoutOrElse({
                    duration: budget,
                    orElse: () =>
                      Effect.fail(
                        failed(
                          "timeout",
                          `The scenario did not finish in ${budget} ms`,
                        ),
                      ),
                  }),
                ),
              );
          if (
            outcome._tag === "Failure" &&
            outcome.failure._tag === "ScenarioUncheckable" &&
            stickyReasons.has(outcome.failure.reason)
          )
            sticky = outcome.failure;
          record({
            adapter: target.adapter,
            scenario,
            verdict:
              outcome._tag === "Success"
                ? "passed"
                : outcome.failure._tag === "ScenarioUncheckable"
                  ? "uncheckable"
                  : "failed",
            reason:
              outcome._tag === "Success" ? "passed" : outcome.failure.reason,
            detail:
              outcome._tag === "Success"
                ? outcome.success
                : clip(outcome.failure.detail),
            durationMs: Math.round(performance.now() - began),
          });
        }),
      { discard: true },
    ),
    Effect.suspend(() => conversation?.handle.release ?? Effect.void),
  );
});

const conformance = Effect.fn("conformance.run")(function* (
  options: ConformanceOptions,
) {
  const startedAt = performance.now();
  const selected = conformanceScenarios.filter(
    (scenario) => !options.scenarios || options.scenarios.includes(scenario),
  );
  const results: ScenarioResult[] = [];
  const record = (result: ScenarioResult) => {
    results.push(result);
    options.onResult?.(result);
  };
  if (!liveOptedIn(options.env)) {
    for (const target of options.targets)
      for (const scenario of selected)
        record({
          adapter: target.adapter,
          scenario,
          verdict: "uncheckable",
          reason: "opt-in-missing",
          detail: `Set ${liveOptInVariable}=1 to run real provider binaries`,
          durationMs: 0,
        });
  } else {
    for (const target of options.targets)
      yield* runTarget(target, selected, options, record);
  }
  const checked: Partial<Record<ConformanceAdapter, number>> = {};
  for (const result of results)
    checked[result.adapter] =
      (checked[result.adapter] ?? 0) +
      (result.verdict === "uncheckable" ? 0 : 1);
  return {
    exitCode: conformanceExitCode(results),
    results,
    checked,
    durationMs: Math.round(performance.now() - startedAt),
  } satisfies ConformanceReport;
});

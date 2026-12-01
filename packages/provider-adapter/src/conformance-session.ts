import type { EdgeJson } from "@codecast/edge-contract";
import type {
  ProviderEvent,
  ResumeSpec,
  StartSpec,
} from "@codecast/provider-contract";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
  environmentProblem,
  failed,
  ScenarioUncheckable,
  type ScenarioProblem,
} from "./conformance-classify";
import { ProviderAdapter, providerAdapterLayer } from "./effect";
import type { ProviderAdapterOptions } from "./options";

type OwnedProviderSession = Extract<
  Effect.Success<ReturnType<(typeof ProviderAdapter)["Service"]["own"]>>,
  { status: "opened" }
>["session"];

const foreignHook = /^A Codex PermissionRequest hook in /u;
const author = { kind: "person", id: "harness-conformance" } as const;
const streamEnded = { kind: "conformance.ended" } as const;
type Item = ProviderEvent | typeof streamEnded;
type PromptOpened = Extract<ProviderEvent, { kind: "prompt.opened" }>;

export interface TurnRecord {
  readonly turn: string | null;
  readonly started: boolean;
  readonly reason: string;
  readonly text: string;
  readonly receipts: readonly string[];
  readonly prompts: readonly PromptOpened["body"][];
  readonly deliveryId: string;
  readonly delivery: string;
}

export interface SessionContext {
  readonly options: ProviderAdapterOptions;
  readonly diagnostics: string[];
  readonly turnTimeoutMs: number;
  readonly cleanupTimeoutMs: number;
}

export const problemFrom = (
  context: SessionContext,
  reason: string,
  detail: string,
  reply?: string,
): ScenarioProblem =>
  environmentProblem([detail, ...context.diagnostics]) ??
  failed(reason, reply === undefined ? detail : `${detail}: ${reply}`);

function note(diagnostics: string[], event: ProviderEvent) {
  if (event.kind === "error")
    diagnostics.push(`${event.body.class}: ${event.body.message}`);
  if (event.kind === "session.ended")
    diagnostics.push(`session ended: ${event.body.reason}`);
}

export const openSession = Effect.fn("conformance.open-session")(function* (
  context: SessionContext,
  spec: StartSpec | ResumeSpec,
) {
  const scope = yield* Scope.make();
  return yield* openIn(context, spec, scope).pipe(
    Effect.onExit((exit) =>
      Exit.isSuccess(exit) ? Effect.void : Scope.close(scope, Exit.void),
    ),
  );
});

const openIn = Effect.fn("conformance.open-in")(function* (
  context: SessionContext,
  spec: StartSpec | ResumeSpec,
  scope: Scope.Closeable,
) {
  const opened = yield* Effect.flatMap(ProviderAdapter, (adapter) =>
    adapter.own(spec),
  ).pipe(
    Scope.provide(scope),
    Effect.provide(providerAdapterLayer(context.options)),
  );
  if (opened.status !== "opened") {
    if (opened.status === "refused" && opened.code === "binary-missing")
      return yield* new ScenarioUncheckable({
        reason: "binary-missing",
        detail: opened.message,
      });
    if (opened.status === "refused" && opened.code === "agent-version")
      return yield* new ScenarioUncheckable({
        reason: "unsupported-version",
        detail: opened.message,
      });
    if (
      opened.status !== "unsupported" &&
      opened.code === "foreign-permission-hook" &&
      foreignHook.test(opened.message)
    )
      return yield* new ScenarioUncheckable({
        reason: "foreign-permission-hook",
        detail: opened.message,
      });
    if (opened.status === "unsupported")
      return yield* new ScenarioUncheckable({
        reason: "unsupported-version",
        detail: `The adapter does not offer ${opened.requires} for this provider version`,
      });
    return yield* problemFrom(
      context,
      "open-refused",
      `${opened.code}: ${opened.message}`,
    );
  }
  return yield* sessionHandle(context, spec, opened.session, scope);
});

const sessionHandle = Effect.fn("conformance.session-handle")(function* (
  context: SessionContext,
  spec: StartSpec,
  session: OwnedProviderSession,
  scope: Scope.Closeable,
) {
  const queue = yield* Queue.unbounded<Item>();
  yield* Effect.forkIn(
    session.events.pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          note(context.diagnostics, event);
          Queue.offerUnsafe(queue, event);
        }),
      ),
      Effect.exit,
      Effect.flatMap((exit) =>
        Effect.sync(() => {
          if (Exit.isFailure(exit))
            context.diagnostics.push(Cause.pretty(exit.cause));
          Queue.offerUnsafe(queue, streamEnded);
        }),
      ),
    ),
    scope,
  );
  const fence = { run: spec.run, fencing_token: spec.fencing_token };

  const take = (label: string) =>
    Queue.take(queue).pipe(
      Effect.flatMap((item) =>
        item.kind === "conformance.ended"
          ? Effect.fail(
              problemFrom(
                context,
                "session-ended",
                `The provider session ended while waiting for ${label}`,
              ),
            )
          : Effect.succeed(item),
      ),
    );

  const within = <A>(
    label: string,
    effect: Effect.Effect<A, ScenarioProblem>,
    timeoutMs = context.turnTimeoutMs,
  ) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () =>
          Effect.fail(
            problemFrom(
              context,
              "timeout",
              `Timed out after ${timeoutMs} ms waiting for ${label}`,
            ),
          ),
      }),
    );

  const answer = Effect.fn("conformance.answer")(function* (
    prompt: PromptOpened["body"],
    decision: EdgeJson,
  ) {
    const outcome = yield* session.answer({
      expected: { ...fence, prompt_id: prompt.prompt_id },
      by: author,
      answer: decision,
    });
    if (outcome.status !== "applied" && outcome.status !== "in-doubt")
      return yield* problemFrom(
        context,
        "answer-rejected",
        `The adapter rejected the prompt answer: ${JSON.stringify(outcome)}`,
      );
  });

  const send = Effect.fn("conformance.send")(function* (text: string) {
    const deliveryId = `harness-conformance-${crypto.randomUUID()}`;
    const outcome = yield* session.steer({
      expected: { ...fence, turn: null },
      delivery_id: deliveryId,
      authors: [author],
      input: [{ type: "text", text }],
    });
    if (outcome.status !== "accepted" && outcome.status !== "in-doubt")
      return yield* problemFrom(
        context,
        "steer-rejected",
        `The adapter rejected the prompt: ${JSON.stringify(outcome)}`,
      );
    return { deliveryId, delivery: outcome.status };
  });

  const finishTurn = Effect.fn("conformance.finish-turn")(function* (
    sent: { deliveryId: string; delivery: string },
    decide: (prompt: PromptOpened["body"]) => EdgeJson,
    seen: { turn: string | null; started: boolean } = {
      turn: null,
      started: false,
    },
  ) {
    let { turn, started } = seen;
    let text = "";
    const receipts: string[] = [];
    const prompts: PromptOpened["body"][] = [];
    while (true) {
      const event = yield* take("the end of the turn");
      if (event.kind === "turn.started" && !started) {
        started = true;
        turn = event.turn;
      } else if (event.kind === "message.assistant") text += event.body.text;
      else if (event.kind === "receipt") receipts.push(event.body.delivery_id);
      else if (event.kind === "prompt.opened") {
        prompts.push(event.body);
        yield* answer(event.body, decide(event.body));
      } else if (
        event.kind === "turn.ended" &&
        (!started || event.turn === turn)
      )
        return {
          turn,
          started,
          reason: event.body.reason,
          text,
          receipts,
          prompts,
          ...sent,
        } satisfies TurnRecord;
    }
  });

  const awaitStart = (label: string) =>
    within(
      label,
      Effect.gen(function* () {
        while (true) {
          const event = yield* take(label);
          if (event.kind === "turn.started") return event.turn;
        }
      }),
    );

  const close = Effect.fn("conformance.close")(function* () {
    const outcome = yield* session.close.pipe(
      Effect.timeoutOption(context.cleanupTimeoutMs),
    );
    const clean = Option.isSome(outcome) && outcome.value.status === "closed";
    if (!clean) session.terminate();
    yield* Scope.close(scope, Exit.void);
    const deadline = Date.now() + context.cleanupTimeoutMs;
    while (!session.processGone() && Date.now() < deadline)
      yield* Effect.sleep(25);
    return { clean, gone: session.processGone() };
  });

  yield* Scope.addFinalizer(
    scope,
    Effect.sync(() => {
      if (!session.processGone()) session.terminate();
    }),
  );

  return {
    checkpoint: session.getCheckpoint,
    processGone: session.processGone,
    turn: (
      text: string,
      decide: (prompt: PromptOpened["body"]) => EdgeJson = () => ({
        type: "deny",
      }),
    ) =>
      within(
        "a completed turn",
        send(text).pipe(Effect.flatMap((sent) => finishTurn(sent, decide))),
      ),
    send,
    awaitStart,
    finishTurn: (
      sent: { deliveryId: string; delivery: string },
      seen: { turn: string | null; started: boolean },
      timeoutMs: number,
    ) =>
      within(
        "the end of the turn",
        finishTurn(sent, () => ({ type: "deny" }), seen),
        timeoutMs,
      ),
    interrupt: (turn: string) =>
      session.interrupt({ expected: { ...fence, turn } }),
    close,
    release: Effect.suspend(() =>
      session.processGone() ? Scope.close(scope, Exit.void) : close(),
    ).pipe(Effect.ignore),
  };
});

export type SessionHandle = Effect.Success<ReturnType<typeof sessionHandle>>;

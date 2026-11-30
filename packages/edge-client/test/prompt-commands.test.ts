import { expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { adjust } from "effect/testing/TestClock";
import { EdgeClient, PromptCommandPump } from "../src/effect";
import type {
  PromptAnswerDispatch,
  PromptAnswerOutcome,
  PromptCommandLatency,
  PromptCommandTarget,
  PromptSessionSnapshot,
} from "../src";
import { reply, scriptedTransport } from "./scripted-transport";

const claim = {
  session: "conv-1",
  run: 2,
  fencing_token: "fence-2",
} as const;

function makeCommand(
  overrides: Partial<{
    command_id: string;
    name: string;
    run: number;
    fencing_token: string;
    prompt_id: string;
    answer: unknown;
  }> = {},
) {
  const run = overrides.run ?? claim.run;
  return {
    v: 1,
    status: "command",
    command_id: overrides.command_id ?? "cmd-1",
    name: overrides.name ?? "prompt_answer",
    claim: {
      session: claim.session,
      run,
      fencing_token: overrides.fencing_token ?? claim.fencing_token,
    },
    expected: {
      kind: "prompt",
      run,
      prompt_id: overrides.prompt_id ?? "prompt-1",
    },
    args: {
      by: { kind: "person", id: "user-1" },
      answer: overrides.answer ?? { behavior: "allow" },
    },
  };
}

function makeTarget(
  initial: PromptSessionSnapshot | undefined,
  onAnswer: (
    session: string,
    request: PromptAnswerDispatch,
  ) => PromptAnswerOutcome = () => ({
    status: "in-doubt",
    reason: "best-effort",
    code: "no-control-ack",
    message: "provider does not ack replies",
  }),
) {
  let snapshot = initial;
  const answers: Array<{ session: string; request: PromptAnswerDispatch }> = [];
  const target: PromptCommandTarget = {
    inspect: (session) => (session === claim.session ? snapshot : undefined),
    answer: async (session, request) => {
      answers.push({ session, request });
      return onAnswer(session, request);
    },
    hasOpenPrompts: () => (snapshot?.openPromptIds.length ?? 0) > 0,
  };
  return {
    target,
    answers,
    setSnapshot(next: PromptSessionSnapshot | undefined) {
      snapshot = next;
    },
  };
}

it.effect(
  "fetches prompt_answer, applies with expected fence, settles completed, and records latency",
  () =>
    Effect.gen(function* () {
      const latencies: PromptCommandLatency[] = [];
      const { target, answers } = makeTarget({
        run: claim.run,
        fencing_token: claim.fencing_token,
        openPromptIds: ["prompt-1"],
      });
      const { transport, calls } = scriptedTransport(
        reply(makeCommand()),
        reply({ v: 1, status: "recorded" }),
        reply({ v: 1, status: "empty" }),
      );
      const layer = PromptCommandPump.layer({
        machine: "machine-1",
        boot: "boot-1",
        target,
        onLatency: (entry) => latencies.push(entry),
      }).pipe(Layer.provide(EdgeClient.layer({ transport })));

      const result = yield* Effect.flatMap(PromptCommandPump, (pump) =>
        pump.drainOnce(),
      ).pipe(Effect.provide(layer));

      expect(result).toEqual({ processed: 1 });
      expect(answers).toEqual([
        {
          session: "conv-1",
          request: {
            expected: {
              run: 2,
              fencing_token: "fence-2",
              prompt_id: "prompt-1",
            },
            by: { kind: "person", id: "user-1" },
            answer: { behavior: "allow" },
          },
        },
      ]);
      expect(calls.map(({ operation }) => operation)).toEqual([
        "commands.next",
        "commands.result",
        "commands.next",
      ]);
      expect(calls[1]?.request).toMatchObject({
        v: 1,
        machine: "machine-1",
        boot: "boot-1",
        command_id: "cmd-1",
        claim,
        outcome: "completed",
      });
      expect(latencies).toHaveLength(1);
      expect(latencies[0]).toMatchObject({
        command_id: "cmd-1",
        session: "conv-1",
        prompt_id: "prompt-1",
        outcome: "completed",
      });
    }),
);

it.effect(
  "refuses stale commands before session.answer for run, fencing_token, closed prompt, or missing session",
  () =>
    Effect.gen(function* () {
      const { target, answers, setSnapshot } = makeTarget({
        run: 2,
        fencing_token: "fence-2",
        openPromptIds: ["prompt-live"],
      });
      const { transport, calls } = scriptedTransport(
        reply(
          makeCommand({
            command_id: "cmd-run",
            run: 1,
            prompt_id: "prompt-live",
          }),
        ),
        reply({ v: 1, status: "recorded" }),
        reply(
          makeCommand({
            command_id: "cmd-fence",
            fencing_token: "old-fence",
            prompt_id: "prompt-live",
          }),
        ),
        reply({ v: 1, status: "recorded" }),
        reply(
          makeCommand({ command_id: "cmd-closed", prompt_id: "prompt-closed" }),
        ),
        reply({ v: 1, status: "recorded" }),
        reply({ v: 1, status: "empty" }),
        reply(
          makeCommand({ command_id: "cmd-missing", prompt_id: "prompt-live" }),
        ),
        reply({ v: 1, status: "recorded" }),
        reply({ v: 1, status: "empty" }),
      );
      const layer = PromptCommandPump.layer({
        machine: "machine-1",
        boot: "boot-1",
        target,
      }).pipe(Layer.provide(EdgeClient.layer({ transport })));

      yield* Effect.flatMap(PromptCommandPump, (pump) =>
        Effect.gen(function* () {
          expect(yield* pump.drainOnce()).toEqual({ processed: 3 });
          setSnapshot(undefined);
          expect(yield* pump.drainOnce()).toEqual({ processed: 1 });
        }),
      ).pipe(Effect.provide(layer));

      expect(answers).toEqual([]);
      const results = calls.filter(
        ({ operation }) => operation === "commands.result",
      );
      expect(results).toHaveLength(4);
      expect(results[0]?.request).toMatchObject({
        command_id: "cmd-run",
        outcome: "stale",
        observed: { kind: "prompt", run: 2, prompt_id: "prompt-live" },
      });
      expect(results[1]?.request).toMatchObject({
        command_id: "cmd-fence",
        outcome: "stale",
        observed: { kind: "prompt", run: 2, prompt_id: "prompt-live" },
      });
      expect(results[2]?.request).toMatchObject({
        command_id: "cmd-closed",
        outcome: "stale",
        observed: { kind: "prompt", run: 2, prompt_id: "prompt-live" },
      });
      expect(results[3]?.request).toMatchObject({
        command_id: "cmd-missing",
        outcome: "stale",
        observed: { kind: "prompt", run: null, prompt_id: null },
      });
    }),
);

it.effect(
  "applies each prompt at most once across duplicate fetches after transient commands.result failure",
  () =>
    Effect.gen(function* () {
      const { target, answers } = makeTarget({
        run: 2,
        fencing_token: "fence-2",
        openPromptIds: ["prompt-1"],
      });
      const { transport, calls } = scriptedTransport(
        reply(makeCommand({ command_id: "cmd-1" })),
        reply(
          { v: 1, status: "error", code: "unavailable", retryable: true },
          503,
        ),
        reply(makeCommand({ command_id: "cmd-1" })),
        reply({ v: 1, status: "recorded" }),
        reply(makeCommand({ command_id: "cmd-2", prompt_id: "prompt-1" })),
        reply({ v: 1, status: "recorded" }),
        reply({ v: 1, status: "empty" }),
      );
      const layer = PromptCommandPump.layer({
        machine: "machine-1",
        boot: "boot-1",
        target,
      }).pipe(
        Layer.provide(
          EdgeClient.layer({
            transport,
            attemptTimeoutMs: 50,
            callTimeoutMs: 50,
          }),
        ),
      );

      yield* Effect.flatMap(PromptCommandPump, (pump) =>
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            Effect.result(pump.drainOnce()),
          );
          yield* adjust("1 second");
          const first = yield* Fiber.join(fiber);
          expect(first._tag).toBe("Failure");
          expect(answers).toHaveLength(1);

          const second = yield* pump.drainOnce();
          expect(second).toEqual({ processed: 2 });
        }),
      ).pipe(Effect.provide(layer));

      expect(answers).toHaveLength(1);
      const results = calls.filter(
        ({ operation }) => operation === "commands.result",
      );
      expect(results[1]?.request).toMatchObject({
        command_id: "cmd-1",
        outcome: "completed",
      });
      expect(results[2]?.request).toMatchObject({
        command_id: "cmd-2",
        outcome: "stale",
      });
    }),
);

it.effect(
  "polls only as a fallback while prompts are open and stays idle with no open prompts",
  () =>
    Effect.gen(function* () {
      const { target, setSnapshot } = makeTarget({
        run: 2,
        fencing_token: "fence-2",
        openPromptIds: [],
      });
      const calls: string[] = [];
      const transport = async (operation: string) => {
        calls.push(operation);
        return { status: 200, body: { v: 1, status: "empty" } };
      };
      const layer = PromptCommandPump.layer({
        machine: "machine-1",
        boot: "boot-1",
        target,
        fallbackPollMs: 1_000,
      }).pipe(Layer.provide(EdgeClient.layer({ transport })));

      yield* Effect.flatMap(PromptCommandPump, (pump) =>
        Effect.gen(function* () {
          yield* adjust("10 seconds");
          expect(calls).toEqual([]);

          setSnapshot({
            run: 2,
            fencing_token: "fence-2",
            openPromptIds: ["prompt-1"],
          });
          yield* pump.notifyPromptState(true);
          yield* adjust("500 millis");
          const afterOpen = calls.length;
          expect(afterOpen).toBeGreaterThanOrEqual(1);

          yield* adjust("1 second");
          expect(calls.length).toBeGreaterThan(afterOpen);

          setSnapshot({
            run: 2,
            fencing_token: "fence-2",
            openPromptIds: [],
          });
          yield* pump.notifyPromptState(false);
          yield* adjust("100 millis");
          const afterClose = calls.length;
          yield* adjust("10 seconds");
          expect(calls.length).toBe(afterClose);
        }),
      ).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "goes idle when commands.next returns empty after a transient result failure",
  () =>
    Effect.gen(function* () {
      const { target, setSnapshot } = makeTarget({
        run: 2,
        fencing_token: "fence-2",
        openPromptIds: ["prompt-1"],
      });
      let step = 0;
      const calls: string[] = [];
      const transport = async (operation: string) => {
        calls.push(operation);
        step += 1;
        if (step === 1)
          return { status: 200, body: makeCommand({ command_id: "cmd-1" }) };
        if (step === 2) {
          return {
            status: 503,
            body: {
              v: 1,
              status: "error",
              code: "unavailable",
              retryable: true,
            },
          };
        }
        return { status: 200, body: { v: 1, status: "empty" } };
      };
      const layer = PromptCommandPump.layer({
        machine: "machine-1",
        boot: "boot-1",
        target,
        fallbackPollMs: 1_000,
      }).pipe(
        Layer.provide(
          EdgeClient.layer({
            transport,
            attemptTimeoutMs: 50,
            callTimeoutMs: 50,
          }),
        ),
      );

      yield* Effect.flatMap(PromptCommandPump, (pump) =>
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            Effect.result(pump.drainOnce()),
          );
          yield* adjust("200 millis");
          expect((yield* Fiber.join(fiber))._tag).toBe("Failure");

          setSnapshot({
            run: 2,
            fencing_token: "fence-2",
            openPromptIds: [],
          });
          expect(yield* pump.drainOnce()).toEqual({ processed: 0 });

          const afterEmpty = calls.length;
          yield* adjust("10 seconds");
          expect(calls.length).toBe(afterEmpty);
        }),
      ).pipe(Effect.provide(layer));
    }),
);

it.effect("goes idle after a permanent 4xx from commands.result", () =>
  Effect.gen(function* () {
    const { target, setSnapshot } = makeTarget({
      run: 2,
      fencing_token: "fence-2",
      openPromptIds: ["prompt-1"],
    });
    let step = 0;
    const calls: string[] = [];
    const transport = async (operation: string) => {
      calls.push(operation);
      step += 1;
      if (step === 1)
        return { status: 200, body: makeCommand({ command_id: "cmd-4xx" }) };
      if (step === 2) {
        return {
          status: 400,
          body: { v: 1, status: "error", code: "invalid", retryable: false },
        };
      }
      return { status: 200, body: { v: 1, status: "empty" } };
    };
    const layer = PromptCommandPump.layer({
      machine: "machine-1",
      boot: "boot-1",
      target,
      fallbackPollMs: 1_000,
    }).pipe(Layer.provide(EdgeClient.layer({ transport })));

    yield* Effect.flatMap(PromptCommandPump, (pump) =>
      Effect.gen(function* () {
        const first = yield* Effect.result(pump.drainOnce());
        expect(first._tag).toBe("Failure");

        setSnapshot({
          run: 2,
          fencing_token: "fence-2",
          openPromptIds: [],
        });
        const afterReject = calls.length;
        yield* adjust("10 seconds");
        expect(calls.length).toBe(afterReject);
      }),
    ).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "trusts live target.hasOpenPrompts over a stale notifyPromptState(true) flag",
  () =>
    Effect.gen(function* () {
      const { target, setSnapshot } = makeTarget({
        run: 2,
        fencing_token: "fence-2",
        openPromptIds: ["prompt-1"],
      });
      const calls: string[] = [];
      const transport = async (operation: string) => {
        calls.push(operation);
        return { status: 200, body: { v: 1, status: "empty" } };
      };
      const layer = PromptCommandPump.layer({
        machine: "machine-1",
        boot: "boot-1",
        target,
        fallbackPollMs: 1_000,
      }).pipe(Layer.provide(EdgeClient.layer({ transport })));

      yield* Effect.flatMap(PromptCommandPump, (pump) =>
        Effect.gen(function* () {
          yield* pump.notifyPromptState(true);
          yield* adjust("100 millis");
          setSnapshot({
            run: 2,
            fencing_token: "fence-2",
            openPromptIds: [],
          });
          yield* adjust("1 second");
          const afterClosedWithoutNotify = calls.length;
          yield* adjust("10 seconds");
          expect(calls.length).toBe(afterClosedWithoutNotify);
        }),
      ).pipe(Effect.provide(layer));
    }),
);

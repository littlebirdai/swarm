import { requireOpened } from "./provider-fixture";
import { expect } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCanonicalEvent, type EdgeJson } from "@codecast/edge-contract";
import { it } from "@codecast/effect-kit/effect/testing";
import type {
  ProviderEventIterator,
  SteerRequest,
} from "@codecast/provider-contract";
import { waitFor } from "@codecast/test-helpers/waitFor";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import {
  createProviderAdapter,
  type ProviderOwnedSession,
  type ProviderAdapterClient,
  type RawProviderFrame,
} from "../src";
import { ProviderAdapter, providerAdapterLayer } from "../src/effect";
import { journalAt } from "./receipt-journal";
import {
  approvalPrompt,
  describePrompt,
  prepareAnswer,
} from "../src/claude-sdk-prompts";
import { Prompt } from "../src/claude-sdk-schema";
import * as Schema from "effect/Schema";
import {
  fence,
  noAnswerAck,
  noReceipt,
  person,
  provider,
  scope,
  steer,
} from "./claude-sdk-fixture";

const cli = join(import.meta.dir, "../../../apps/cli/src/claudeSdk");

for (const mode of ["form", "openai/form", "openaiForm", "url"] as const) {
  it.effect(
    `LC7: a Claude ${mode} elicitation keeps response content off the event log`,
    () =>
      Effect.gen(function* () {
        const wire = yield* Schema.decodeUnknownEffect(Prompt)({
          type: "control_request",
          request_id: "elicitation-1",
          request: {
            subtype: "elicitation",
            mcp_server_name: "fixture",
            message: "Confirm the request",
            mode,
            ...(mode === "url"
              ? { url: "https://example.test/confirm" }
              : { requested_schema: { type: "object" } }),
          },
        });
        expect(
          approvalPrompt(wire, "prompt-1", "provider-session"),
        ).toMatchObject({
          method: "elicitation",
          requestKey: "claude-elicitation:provider-session:elicitation-1",
          params: { mode },
        });
        const details = yield* describePrompt(wire, "prompt-1");
        expect(details?.events).toMatchObject([
          {
            kind: "prompt.opened",
            body: { kind: "question", tool_call_id: "elicitation-1" },
          },
        ]);
        if (!details) throw new Error("Missing elicitation");
        expect(
          yield* prepareAnswer(wire, details, {
            type: "elicitation",
            action: "accept",
            content: { response: "typed value" },
          }),
        ).toEqual({
          response: { action: "accept", content: { response: "typed value" } },
          publicAnswer: { type: "elicitation", action: "accept" },
        });
        expect(yield* prepareAnswer(wire, details, { type: "deny" })).toEqual({
          response: { action: "decline" },
          publicAnswer: { type: "deny" },
        });
      }),
  );
}

function recording(name: string) {
  const cwd = mkdtempSync(join(tmpdir(), "adapter-claude-recording-"));
  const path = join(cwd, "wire-log");
  const raw: RawProviderFrame[] = [];
  const options = {
    provider,
    env: { FAKE_CLAUDE_RECORDINGS: name, FAKE_CLAUDE_LOG: path },
    command: [process.execPath, join(cli, "testing/fakeClaude.ts")] as const,
    retainRaw: (frame: RawProviderFrame) => {
      raw.push(frame);
    },
  };
  return {
    options,
    spec: { ...scope, ...fence, cwd },
    log: () => (existsSync(path) ? readFileSync(path, "utf8") : ""),
    raw,
    remove: () => rmSync(cwd, { force: true, recursive: true }),
  };
}

function recordedCase(
  name: string,
  label: string,
  run: (
    session: ProviderOwnedSession,
    fake: ReturnType<typeof recording>,
    client: ProviderAdapterClient,
  ) => Promise<void>,
  checkpoint?: string,
) {
  it.effect(label, () =>
    Effect.promise(async () => {
      const fake = recording(name);
      const client = createProviderAdapter(fake.options);
      try {
        const { session } = requireOpened(
          checkpoint
            ? await client.resume({ ...fake.spec, checkpoint })
            : await client.start(fake.spec),
        );
        await run(session, fake, client);
      } finally {
        await client.dispose();
        fake.remove();
      }
    }),
  );
}

async function through<K extends string>(
  events: ProviderEventIterator,
  end: K,
) {
  const found = [];
  for (;;) {
    const result = await events.next();
    if (result.done) throw new Error(`Missing ${end}`);
    const event = result.value;
    expect(parseCanonicalEvent(event).ok).toBe(true);
    found.push(event);
    if (event.kind === end) return found;
  }
}

function input(
  delivery_id: string,
  text: string,
  turn: string | null = null,
): SteerRequest {
  return {
    ...steer,
    delivery_id,
    input: [{ type: "text", text }],
    expected: { ...fence, turn },
  };
}

for (const name of ["text", "no-result", "limit", "resume-first"] as const) {
  recordedCase(
    name,
    `the ${name} recording emits text or a terminal error and closes the turn`,
    async (session, fake, client) => {
      expect(client.provider.capabilities).toEqual([
        "own",
        "steer-mid-turn",
        "interrupt",
        "prompts",
        "resume",
      ]);
      const first = input("seen-text", "fixture text");
      expect(await session.steer(first)).toEqual(noReceipt);
      const events = await through(
        session.events[Symbol.asyncIterator](),
        "turn.ended",
      );
      expect(events[0]).toMatchObject({
        kind: "turn.started",
        seq: scope.afterSeq + 1,
      });
      expect(events.find(({ kind }) => kind === "message.user")).toMatchObject({
        body: {
          delivery_id: "seen-text",
          text: "fixture text",
          authors: [person],
        },
      });
      if (name === "limit") {
        expect(events.find(({ kind }) => kind === "error")).toMatchObject({
          body: { class: "rate_limit", retryable: true },
        });
        expect(events.at(-1)).toMatchObject({ body: { reason: "failed" } });
      } else {
        expect(events.some(({ kind }) => kind === "message.assistant")).toBe(
          true,
        );
        expect(events.at(-1)).toMatchObject({
          body: {
            reason: name === "no-result" ? "no-result" : "completed",
          },
        });
      }
      expect(events.some(({ kind }) => kind === "receipt")).toBe(false);
      expect(session.recoveredReceipts).toEqual([]);
    },
  );
}

const resumeCheckpoint = "00000000-0000-4000-8000-000000000001";
recordedCase(
  "resume",
  "resume passes the saved checkpoint to the recording process",
  async (session, fake) => {
    const checkpoint = session.getCheckpoint();
    expect(checkpoint).toBe(resumeCheckpoint);
    expect(fake.log()).toContain(`--resume=${checkpoint}`);
    expect(fake.log()).not.toContain("--session-id=");
    expect(await session.steer(steer)).toEqual(noReceipt);
    const turn = await through(
      session.events[Symbol.asyncIterator](),
      "turn.ended",
    );
    expect(turn.some(({ kind }) => kind === "message.assistant")).toBe(true);
  },
  resumeCheckpoint,
);

for (const name of ["tool-allow", "tool-deny", "ask"] as const) {
  recordedCase(
    name,
    `the ${name} recording projects a prompt, settlement, and tool result`,
    async (session) => {
      expect(await session.steer(steer)).toEqual(noReceipt);
      const events = session.events[Symbol.asyncIterator]();
      const start = await through(events, "prompt.opened");
      const prompt = start.find((event) => event.kind === "prompt.opened")!;
      const tool = start.find((event) => event.kind === "tool.call")!;
      expect(tool.kind).toBe("tool.call");
      expect(prompt.body.kind).toBe(name === "ask" ? "question" : "permission");
      expect(prompt.body.tool_call_id).toBe(tool.body.call_id);
      const option =
        name === "tool-deny" ? "deny" : name === "ask" ? "0" : "allow";
      expect(
        prompt.body.options?.find(({ id }) => id === option)?.label,
      ).toBeTruthy();
      const selection: EdgeJson =
        name === "ask"
          ? { type: "option", option_id: "0#0" }
          : { type: option };
      expect(
        await session.answer({
          expected: { ...fence, prompt_id: prompt.body.prompt_id },
          by: person,
          answer: selection,
        }),
      ).toEqual(noAnswerAck);
      const end = await through(events, "turn.ended");
      expect(end).toContainEqual(
        expect.objectContaining({
          kind: "prompt.settled",
          body: {
            prompt_id: prompt.body.prompt_id,
            answer: selection,
            by: person,
          },
        }),
      );
      expect(end.find(({ kind }) => kind === "tool.result")).toMatchObject({
        body: {
          call_id: tool.body.call_id,
          is_error: name === "tool-deny",
        },
      });
    },
  );
}

recordedCase(
  "steer",
  "recorded mid-turn steer uses next priority and one turn consumes both inputs",
  async (session, fake) => {
    const events = session.events[Symbol.asyncIterator]();
    expect(await session.steer(input("first", "first fixture input"))).toEqual(
      noReceipt,
    );
    const start = await through(events, "turn.started");
    const turn = start[0]!.turn;
    expect(
      await session.steer(input("second", "second fixture input", turn)),
    ).toEqual(noReceipt);
    const end = await through(events, "turn.ended");
    expect(fake.log()).toContain("user priority=next");
    expect(
      end
        .filter((event) => event.kind === "message.user")
        .map((event) => event.body.delivery_id),
    ).toEqual(["first", "second"]);
    expect(end.every((event) => event.turn === turn)).toBe(true);
    expect(end.some(({ kind }) => kind === "tool.result")).toBe(true);
  },
);

recordedCase(
  "interrupt",
  "recorded interrupt leaves the next idle steer able to start a turn",
  async (session) => {
    const events = session.events[Symbol.asyncIterator]();
    expect(await session.steer(input("first", "first fixture input"))).toEqual(
      noReceipt,
    );
    const start = await through(events, "turn.started");
    expect(
      await session.interrupt({
        expected: { ...fence, turn: start[0]!.turn! },
      }),
    ).toEqual({ status: "applied" });
    expect((await through(events, "turn.ended")).at(-1)).toMatchObject({
      body: { reason: "interrupted" },
    });
    expect(
      await session.steer(input("second", "second fixture input")),
    ).toEqual(noReceipt);
    const next = await through(events, "turn.ended");
    expect(next[0]).toMatchObject({ kind: "turn.started" });
    expect(next[0]?.turn).not.toBe(start[0]?.turn);
    expect(next.at(-1)).toMatchObject({ body: { reason: "completed" } });
  },
);

recordedCase(
  "clear",
  "recorded /clear updates the checkpoint and keeps the process open",
  async (session, fake) => {
    const previous = session.getCheckpoint();
    const events = session.events[Symbol.asyncIterator]();
    expect(await session.steer(steer)).toEqual(noReceipt);
    await through(events, "turn.ended");
    expect(await session.steer(input("clear", "/clear"))).toEqual(noReceipt);
    const reset = await through(events, "turn.ended");
    const checkpoint = session.getCheckpoint();
    expect(checkpoint).not.toBe(previous);
    expect(
      reset.find(
        (event) =>
          event.kind === "context" &&
          "checkpoint" in (event.body.data as object),
      ),
    ).toMatchObject({
      body: { data: { checkpoint } },
    });
    const recordedInit = fake.raw
      .map(({ line }) => JSON.parse(line))
      .find(
        (frame) =>
          frame.type === "system" &&
          frame.subtype === "init" &&
          frame.session_id !== previous,
      );
    expect(checkpoint).toBe(recordedInit.session_id);
    expect(
      await session.steer(input("after-clear", "third fixture input")),
    ).toEqual(noReceipt);
    const next = await through(events, "turn.ended");
    expect(next.some(({ kind }) => kind === "message.assistant")).toBe(true);
    expect(fake.log().match(/^spawn /gm)).toHaveLength(1);
  },
);

it.effect(
  "a recorded initialize hang times out without opening a session",
  () =>
    Effect.gen(function* () {
      const fake = recording("hang");
      try {
        const adapter = yield* ProviderAdapter.pipe(
          Effect.provide(providerAdapterLayer(fake.options)),
        );
        const opening = yield* Effect.forkChild(adapter.own(fake.spec));
        expect(
          yield* Effect.promise(() =>
            waitFor(() => fake.log().includes("control initialize"), 2500, 5),
          ),
        ).toBe(true);
        yield* TestClock.adjust("31 seconds");
        expect(yield* Fiber.join(opening)).toMatchObject({
          status: "in-doubt",
          reason: "unknown",
          code: "timeout",
        });
      } finally {
        fake.remove();
      }
    }),
);

function clearWithJournal(
  label: string,
  run: (
    session: ProviderOwnedSession,
    fake: ReturnType<typeof recording>,
    journal: ReturnType<typeof journalAt>,
    probe: { ranAhead?: boolean },
  ) => Promise<void>,
  wrap: (
    journal: ReturnType<typeof journalAt>,
    session: () => ProviderOwnedSession | undefined,
    probe: { ranAhead?: boolean },
  ) => ReturnType<typeof journalAt>,
) {
  it.effect(label, () =>
    Effect.promise(async () => {
      const fake = recording("clear");
      const journal = journalAt(fake.spec.cwd);
      const probe: { ranAhead?: boolean } = {};
      let opened: ProviderOwnedSession | undefined;
      const client = createProviderAdapter({
        ...fake.options,
        receiptJournal: wrap(journal, () => opened, probe),
      });
      try {
        opened = requireOpened(await client.start(fake.spec)).session;
        await run(opened, fake, journal, probe);
      } finally {
        await client.dispose();
        fake.remove();
      }
    }),
  );
}

const noAbort = new AbortController().signal;
const waiting = {
  status: "in-doubt",
  reason: "best-effort",
  code: "no-receipt",
  message: "Claude has not confirmed a journaled user message",
} as const;

clearWithJournal(
  "a /clear receipt is carried to the new checkpoint before it is published",
  async (session, fake, journal, probe) => {
    const previous = session.getCheckpoint();
    const events = session.events[Symbol.asyncIterator]();
    expect(await session.steer(steer)).toEqual(waiting);
    const first = await through(events, "turn.ended");
    expect(await session.steer(input("clear", "/clear"))).toEqual(waiting);
    const reset = await through(events, "turn.ended");
    const checkpoint = session.getCheckpoint();
    expect(checkpoint).not.toBe(previous);
    expect(probe.ranAhead).toBe(false);
    const receipts = [...first, ...reset].filter(
      ({ kind }) => kind === "receipt",
    );
    expect(receipts.map(({ body }) => body)).toEqual([
      { delivery_id: steer.delivery_id },
      { delivery_id: "clear" },
    ]);
    const announced = reset.findIndex(
      (event) =>
        event.kind === "context" && "checkpoint" in (event.body.data as object),
    );
    expect(announced).toBeGreaterThan(
      reset.findIndex(({ kind }) => kind === "receipt"),
    );
    const before = await journal.find(
      fake.spec.session,
      previous,
      "clear",
      noAbort,
    );
    expect(before).toBeDefined();
    expect(
      await journal.find(fake.spec.session, checkpoint, "clear", noAbort),
    ).toEqual(before);
    expect(
      await journal.find(
        fake.spec.session,
        checkpoint,
        steer.delivery_id,
        noAbort,
      ),
    ).toBeUndefined();
    expect(await session.steer(input("clear", "/clear"))).toEqual({
      status: "duplicate",
      receipt: { delivery_id: "clear" },
    });
    expect(fake.log().match(/^user /gm)).toHaveLength(2);
  },
  (journal, session, probe) => ({
    ...journal,
    async record(id, checkpoint, record, signal) {
      if (record.delivery_id === "clear" && probe.ranAhead === undefined) {
        probe.ranAhead = await waitFor(
          () => session()!.getCheckpoint() !== checkpoint,
          300,
          5,
        );
      }
      await journal.record(id, checkpoint, record, signal);
    },
  }),
);

clearWithJournal(
  "a /clear whose receipt cannot be carried keeps the old checkpoint",
  async (session, fake, journal) => {
    const previous = session.getCheckpoint();
    const events = session.events[Symbol.asyncIterator]();
    await session.steer(steer);
    await through(events, "turn.ended");
    await session.steer(input("clear", "/clear"));
    const reset = await through(events, "turn.ended");
    expect(session.getCheckpoint()).toBe(previous);
    expect(
      reset.some(
        (event) =>
          event.kind === "context" &&
          "checkpoint" in (event.body.data as object),
      ),
    ).toBe(false);
    expect(
      await journal.find(scope.session, previous, "clear", noAbort),
    ).toBeDefined();
    const third = input("after-clear", "third fixture input");
    expect(await session.steer(third)).toEqual(waiting);
    const after = await through(events, "turn.ended");
    expect(
      after.filter(({ kind }) => kind === "receipt").map(({ body }) => body),
    ).toEqual([{ delivery_id: "after-clear" }]);
    expect(session.getCheckpoint()).toBe(previous);
    expect(
      await journal.find(scope.session, previous, "after-clear", noAbort),
    ).toBeDefined();
    expect(await session.steer(third)).toEqual({
      status: "duplicate",
      receipt: { delivery_id: "after-clear" },
    });
    expect(fake.log().match(/^user /gm)).toHaveLength(3);
  },
  (journal, session) => ({
    ...journal,
    async record(id, checkpoint, record, signal) {
      if (checkpoint !== session()!.getCheckpoint())
        throw new Error("journal is full");
      await journal.record(id, checkpoint, record, signal);
    },
  }),
);

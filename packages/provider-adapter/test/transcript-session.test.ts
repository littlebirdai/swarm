import { describe, expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import { parseCanonicalEvent } from "@codecast/edge-contract";
import type { ProviderEvent, SteerRequest } from "@codecast/provider-contract";
import { providerConformance } from "@codecast/provider-contract/test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  createProviderAdapter,
  type TranscriptObservation,
  type TranscriptPasteRequest,
  type TranscriptReader,
} from "../src";
import { ProviderAdapter, providerAdapterLayer } from "../src/effect";
import { transcriptContract } from "./transcript-contract";
import {
  documentDecoder,
  fakeTranscriptFiles,
  line,
  lineDecoder,
  observation,
  observeSpec,
  pasteFence,
  pasteRecorder,
  transcriptPath,
  type FakeRecord,
} from "./transcript-fixture";

const provider = { agent: "transcript-fixture", version: "1.0.0" };
const retainRaw = () => {};

providerConformance("observed transcript", transcriptContract);

type ObserveInput = Parameters<
  Effect.Success<typeof ProviderAdapter>["observe"]
>[0];

function openObserved(
  transcript: TranscriptObservation,
  spec: ObserveInput = observeSpec,
) {
  return Effect.gen(function* () {
    const adapter = yield* ProviderAdapter;
    const opened = yield* adapter.observe(spec);
    if (opened.status !== "opened")
      return yield* Effect.die(new Error(JSON.stringify(opened)));
    const session = opened.session;
    const pull = yield* Stream.toPull(session.events);
    const buffer: ProviderEvent[] = [];
    const take = (count: number) =>
      Effect.gen(function* () {
        while (buffer.length < count) buffer.push(...(yield* pull));
        return buffer.splice(0, count);
      });
    const position = (known: boolean) =>
      Effect.gen(function* () {
        for (let attempt = 0; attempt < 1000; attempt++) {
          if (session.getPosition().known === known) return;
          yield* Effect.yieldNow;
        }
        return yield* Effect.die(new Error(`position never became ${known}`));
      });
    return { session, pull, take, settled: position(true), position };
  }).pipe(
    Effect.provide(providerAdapterLayer({ provider, retainRaw, transcript })),
  );
}

function summary(event: ProviderEvent) {
  const parsed = parseCanonicalEvent(event);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.error));
  const { kind, seq, turn, source, body } = parsed.value;
  const id =
    kind === "message.assistant"
      ? body.message_id
      : kind === "message.user"
        ? body.text
        : kind;
  return { kind, seq, turn, source, id };
}

const ids = (events: readonly ProviderEvent[]) =>
  events.map((event) => [summary(event).seq, summary(event).id]);

const steerAt = (
  turn: string | null,
  overrides: Partial<SteerRequest["expected"]> = {},
): SteerRequest => ({
  expected: {
    run: 1,
    fencing_token: "fence",
    turn,
    pane_instance: 7,
    ...overrides,
  },
  delivery_id: "delivery-1",
  authors: [{ kind: "person", id: "person-1" }],
  input: [{ type: "text", text: "hello" }],
});

const assistants = (from: number, to: number): FakeRecord[] =>
  Array.from({ length: to - from + 1 }, (_, index) => ({
    id: `e${from + index}`,
    kind: "assistant",
  }));

describe("observed transcript session", () => {
  it.effect("streams appended records with increasing sequence", () =>
    Effect.gen(function* () {
      const files = fakeTranscriptFiles();
      files.create(
        transcriptPath,
        line({ id: "a", kind: "assistant", text: "one" }) +
          line({ id: "b", kind: "assistant", text: "two" }),
      );
      const { take } = yield* openObserved(observation(files));
      expect((yield* take(2)).map(summary)).toEqual([
        {
          kind: "message.assistant",
          seq: 1,
          turn: null,
          source: "observed",
          id: "a",
        },
        {
          kind: "message.assistant",
          seq: 2,
          turn: null,
          source: "observed",
          id: "b",
        },
      ]);
      const partial = line({ id: "c", kind: "assistant", text: "three" });
      files.append(transcriptPath, partial.slice(0, 10));
      files.append(transcriptPath, partial.slice(10));
      expect(ids(yield* take(1))).toEqual([[3, "c"]]);
    }),
  );

  it.effect("suppresses records whose ID it already emitted", () =>
    Effect.gen(function* () {
      const files = fakeTranscriptFiles();
      files.create(
        transcriptPath,
        line({ id: "a", kind: "assistant" }) +
          line({ id: "a", kind: "assistant" }),
      );
      const { take } = yield* openObserved(observation(files));
      files.append(
        transcriptPath,
        line({ id: "a", kind: "assistant" }) +
          line({ id: "b", kind: "assistant" }),
      );
      expect(ids(yield* take(2))).toEqual([
        [1, "a"],
        [2, "b"],
      ]);
    }),
  );

  it.effect("resumes after the checkpoint of a delivered sequence", () =>
    Effect.gen(function* () {
      const files = fakeTranscriptFiles();
      files.create(
        transcriptPath,
        line({ id: "a", kind: "assistant" }) +
          line({ id: "b", kind: "assistant" }),
      );
      const first = yield* openObserved(observation(files));
      yield* first.take(2);
      const latest = first.session.getCheckpoint();
      const atOne = first.session.checkpointAt(1);
      expect(latest).toBeDefined();
      expect(first.session.checkpointAt(5)).toBeUndefined();
      expect(yield* first.session.close).toEqual({ status: "closed" });
      files.append(transcriptPath, line({ id: "c", kind: "assistant" }));

      const resumed = yield* openObserved(observation(files), {
        ...observeSpec,
        afterSeq: 2,
        checkpoint: latest,
      });
      expect(ids(yield* resumed.take(1))).toEqual([[3, "c"]]);

      const replay = yield* openObserved(observation(files), {
        ...observeSpec,
        afterSeq: 1,
        checkpoint: atOne,
      });
      expect(ids(yield* replay.take(2))).toEqual([
        [2, "b"],
        [3, "c"],
      ]);
    }),
  );

  it.effect("refuses a checkpoint that does not match the sequence", () =>
    Effect.gen(function* () {
      const files = fakeTranscriptFiles();
      files.create(transcriptPath, line({ id: "a", kind: "assistant" }));
      const first = yield* openObserved(observation(files));
      yield* first.take(1);
      const checkpoint = first.session.getCheckpoint();
      const adapter = yield* ProviderAdapter;
      expect(
        yield* adapter.observe({ ...observeSpec, afterSeq: 4, checkpoint }),
      ).toMatchObject({ status: "refused", code: "checkpoint-mismatch" });
      expect(
        yield* adapter.observe({ ...observeSpec, checkpoint: "{" }),
      ).toMatchObject({ status: "refused", code: "checkpoint-invalid" });
    }).pipe(
      Effect.provide(
        providerAdapterLayer({
          provider,
          retainRaw,
          transcript: observation(fakeTranscriptFiles()),
        }),
      ),
    ),
  );

  it.effect("refuses to open when the watch cannot be set", () => {
    const files = fakeTranscriptFiles();
    files.failWatch(new Error("EMFILE: too many open files"));
    return Effect.gen(function* () {
      const adapter = yield* ProviderAdapter;
      expect(yield* adapter.observe(observeSpec)).toMatchObject({
        status: "refused",
        code: "transcript-watch",
      });
      expect(files.openHandles.size).toBe(0);
    }).pipe(
      Effect.provide(
        providerAdapterLayer({
          provider,
          retainRaw,
          transcript: observation(files),
        }),
      ),
    );
  });

  it.effect("drains the old file's tail before following a rotation", () =>
    Effect.gen(function* () {
      const files = fakeTranscriptFiles();
      files.create(transcriptPath, line({ id: "a", kind: "assistant" }));
      const { take } = yield* openObserved(observation(files));
      yield* take(1);
      files.append(
        transcriptPath,
        line({ id: "tail", kind: "assistant" }),
        true,
      );
      const [oldHandle] = files.openHandles;
      files.create(
        transcriptPath,
        line({ id: "a", kind: "assistant" }) +
          line({ id: "fresh", kind: "assistant" }),
      );
      expect(ids(yield* take(2))).toEqual([
        [2, "tail"],
        [3, "fresh"],
      ]);
      expect(files.closedHandles).toContain(oldHandle!);
      expect(files.openHandles.size).toBe(1);
    }),
  );

  it.effect(
    "a failed close during rotation does not fail the final close",
    () =>
      Effect.gen(function* () {
        const files = fakeTranscriptFiles();
        files.create(transcriptPath, line({ id: "a", kind: "assistant" }));
        const { session, take } = yield* openObserved(observation(files));
        yield* take(1);
        files.failNextCloses(1);
        files.create(transcriptPath, line({ id: "b", kind: "assistant" }));
        expect(ids(yield* take(1))).toEqual([[2, "b"]]);
        expect(yield* session.close).toEqual({ status: "closed" });
      }),
  );

  it.effect("rereads a truncated file from the start", () =>
    Effect.gen(function* () {
      const files = fakeTranscriptFiles();
      files.create(
        transcriptPath,
        line({ id: "a", kind: "assistant", text: "a long first record" }) +
          line({ id: "b", kind: "assistant" }),
      );
      const { take } = yield* openObserved(observation(files));
      yield* take(2);
      files.replace(
        transcriptPath,
        line({ id: "b", kind: "assistant" }) +
          line({ id: "c", kind: "assistant" }),
      );
      expect(ids(yield* take(1))).toEqual([[3, "c"]]);
    }),
  );

  it.effect("reopens the path after it appears and after a read failure", () =>
    Effect.gen(function* () {
      const files = fakeTranscriptFiles();
      const { take } = yield* openObserved(observation(files));
      files.create(transcriptPath, line({ id: "a", kind: "assistant" }), true);
      yield* TestClock.adjust(50);
      expect(ids(yield* take(1))).toEqual([[1, "a"]]);
      files.failNextReads(1);
      files.append(transcriptPath, line({ id: "b", kind: "assistant" }));
      yield* TestClock.adjust(50);
      expect(ids(yield* take(1))).toEqual([[2, "b"]]);
    }),
  );

  it.effect("re-decodes a document transcript and emits only new records", () =>
    Effect.gen(function* () {
      const files = fakeTranscriptFiles();
      files.create(
        transcriptPath,
        JSON.stringify([{ id: "a", kind: "assistant" }]),
      );
      const { take } = yield* openObserved(
        observation(files, { decoder: () => documentDecoder }),
      );
      yield* take(1);
      files.replace(
        transcriptPath,
        JSON.stringify([
          { id: "a", kind: "assistant" },
          { id: "b", kind: "assistant" },
        ]),
      );
      expect(ids(yield* take(1))).toEqual([[2, "b"]]);
    }),
  );

  it.effect("detects a same-size document rewrite without a watch event", () =>
    Effect.gen(function* () {
      const files = fakeTranscriptFiles();
      files.create(
        transcriptPath,
        JSON.stringify([{ id: "a", kind: "assistant", text: "xx" }]),
      );
      const { take } = yield* openObserved(
        observation(files, { decoder: () => documentDecoder }),
      );
      yield* take(1);
      files.replace(
        transcriptPath,
        JSON.stringify([{ id: "b", kind: "assistant", text: "xx" }]),
        true,
      );
      yield* TestClock.adjust(50);
      expect(ids(yield* take(1))).toEqual([[2, "b"]]);
    }),
  );

  it.effect("emits each entry of a long document once as it grows", () =>
    Effect.gen(function* () {
      const files = fakeTranscriptFiles();
      const records = assistants(1, 4100);
      files.create(transcriptPath, JSON.stringify(records));
      const { take } = yield* openObserved(
        observation(files, { decoder: () => documentDecoder }),
      );
      const first = yield* take(4100);
      expect(ids([first[0]!, first[4099]!])).toEqual([
        [1, "e1"],
        [4100, "e4100"],
      ]);
      for (const next of [4101, 4102]) {
        records.push(...assistants(next, next));
        files.replace(transcriptPath, JSON.stringify(records));
        expect(ids(yield* take(1))).toEqual([[next, `e${next}`]]);
      }
      records.push(...assistants(4103, 4103));
      files.replace(transcriptPath, JSON.stringify(records));
      expect(ids(yield* take(1))).toEqual([[4103, "e4103"]]);
    }),
  );

  it.effect("resumes a long document from its checkpoint without replay", () =>
    Effect.gen(function* () {
      const files = fakeTranscriptFiles();
      const records = assistants(1, 320);
      files.create(transcriptPath, JSON.stringify(records));
      const transcript = observation(files, {
        decoder: () => documentDecoder,
      });
      const first = yield* openObserved(transcript);
      yield* first.take(320);
      const checkpoint = first.session.checkpointAt(320);
      yield* first.session.close;
      records.push(...assistants(321, 321));
      files.replace(transcriptPath, JSON.stringify(records));
      const resumed = yield* openObserved(transcript, {
        ...observeSpec,
        afterSeq: 320,
        checkpoint,
      });
      expect(ids(yield* resumed.take(1))).toEqual([[321, "e321"]]);
    }),
  );

  it.effect("projects only the turn boundaries the transcript records", () =>
    Effect.gen(function* () {
      const files = fakeTranscriptFiles();
      const recorder = pasteRecorder();
      files.create(
        transcriptPath,
        line({ id: "t1", kind: "turn.started", turn: "t1" }) +
          line({ id: "u1", kind: "user", turn: "t1", text: "question" }),
      );
      const { session, take, settled } = yield* openObserved(
        observation(files, { paste: recorder.paste }),
        { ...observeSpec, paste: pasteFence },
      );
      expect((yield* take(2)).map(summary)).toEqual([
        {
          kind: "turn.started",
          seq: 1,
          turn: "t1",
          source: "observed",
          id: "turn.started",
        },
        {
          kind: "message.user",
          seq: 2,
          turn: "t1",
          source: "observed",
          id: "question",
        },
      ]);
      yield* settled;
      expect(yield* session.steer(steerAt("t1"))).toEqual({
        status: "unsupported",
        requires: "steer-mid-turn",
      });
      expect(yield* session.steer(steerAt(null))).toEqual({
        status: "stale",
        observed: { kind: "turn", turn: "t1" },
      });
      files.append(
        transcriptPath,
        line({ id: "a1", kind: "assistant", turn: "t1" }) +
          line({ id: "e1", kind: "turn.ended", turn: "t1" }),
      );
      expect((yield* take(2)).map((event) => summary(event).kind)).toEqual([
        "message.assistant",
        "turn.ended",
      ]);
      expect(yield* session.steer(steerAt(null, { run: 2 }))).toEqual({
        status: "stale",
        observed: { kind: "turn", turn: null },
      });
      expect(
        yield* session.steer(steerAt(null, { fencing_token: "old" })),
      ).toEqual({ status: "stale", observed: { kind: "turn", turn: null } });
      expect(yield* session.steer(steerAt(null, { pane_instance: 8 }))).toEqual(
        {
          status: "stale",
          observed: { kind: "terminal", run: 1, pane_instance: 7 },
        },
      );
      expect(yield* session.steer(steerAt(null))).toMatchObject({
        status: "in-doubt",
        reason: "best-effort",
      });
      expect(recorder.requests).toEqual([
        {
          session: "session-1",
          run: 1,
          pane_instance: 7,
          fencing_token: "fence",
          text: "hello",
        },
      ]);
    }),
  );

  it.effect("refuses paste when the transcript cannot prove turns", () =>
    Effect.gen(function* () {
      const files = fakeTranscriptFiles();
      const recorder = pasteRecorder();
      files.create(transcriptPath, line({ id: "a", kind: "assistant" }));
      const { session, take, settled } = yield* openObserved(
        observation(files, {
          paste: recorder.paste,
          decoder: () => lineDecoder(false),
        }),
        { ...observeSpec, paste: pasteFence },
      );
      yield* take(1);
      yield* settled;
      expect(yield* session.steer(steerAt(null))).toMatchObject({
        status: "refused",
        code: "position-unknown",
      });
      expect(recorder.requests).toEqual([]);
    }),
  );

  it.effect("a resumed session proves its position before a paste", () =>
    Effect.gen(function* () {
      const files = fakeTranscriptFiles();
      const recorder = pasteRecorder();
      files.create(transcriptPath, line({ id: "a", kind: "assistant" }));
      const transcript = observation(files, { paste: recorder.paste });
      const first = yield* openObserved(transcript);
      yield* first.take(1);
      const checkpoint = first.session.getCheckpoint();
      yield* first.session.close;
      files.remove(transcriptPath, true);
      const resumed = yield* openObserved(transcript, {
        ...observeSpec,
        afterSeq: 1,
        checkpoint,
        paste: pasteFence,
      });
      expect(yield* resumed.session.steer(steerAt(null))).toMatchObject({
        status: "refused",
        code: "position-unknown",
      });
      files.create(
        transcriptPath,
        line({ id: "a", kind: "assistant" }) +
          line({ id: "t2", kind: "turn.started", turn: "t2" }),
        true,
      );
      yield* TestClock.adjust(50);
      expect(ids(yield* resumed.take(1))).toEqual([[2, "turn.started"]]);
      yield* resumed.settled;
      expect(yield* resumed.session.steer(steerAt(null))).toEqual({
        status: "stale",
        observed: { kind: "turn", turn: "t2" },
      });
      expect(recorder.requests).toEqual([]);
    }),
  );

  it.effect("a failed read forgets the proven position", () =>
    Effect.gen(function* () {
      const files = fakeTranscriptFiles();
      files.create(transcriptPath, line({ id: "a", kind: "assistant" }));
      const recorder = pasteRecorder();
      const { session, take, settled, position } = yield* openObserved(
        observation(files, { paste: recorder.paste }),
        { ...observeSpec, paste: pasteFence },
      );
      yield* take(1);
      yield* settled;
      files.failNextReads(5);
      files.append(transcriptPath, line({ id: "b", kind: "assistant" }));
      yield* position(false);
      expect(yield* session.steer(steerAt(null))).toMatchObject({
        status: "refused",
        code: "position-unknown",
      });
      expect(recorder.requests).toEqual([]);
    }),
  );

  it.effect("a decoder defect fails the stream and closes actions", () =>
    Effect.gen(function* () {
      const files = fakeTranscriptFiles();
      files.create(transcriptPath);
      const { session, pull } = yield* openObserved(
        observation(files, {
          decoder: () => ({
            framing: "lines",
            provesTurns: true,
            decode() {
              throw new Error("decoder defect");
            },
          }),
          paste: pasteRecorder().paste,
        }),
        { ...observeSpec, paste: pasteFence },
      );
      files.append(transcriptPath, line({ id: "a", kind: "assistant" }));
      expect(Exit.isFailure(yield* Effect.exit(pull))).toBe(true);
      expect(yield* session.steer(steerAt(null))).toEqual({ status: "closed" });
    }),
  );

  it.effect("serializes concurrent pastes into one pane", () =>
    Effect.gen(function* () {
      const files = fakeTranscriptFiles();
      files.create(transcriptPath, line({ id: "a", kind: "assistant" }));
      const started: TranscriptPasteRequest[] = [];
      const gates: { resolve: () => void }[] = [];
      const { session, take, settled } = yield* openObserved(
        observation(files, {
          paste: async (request) => {
            started.push(request);
            const gate = Promise.withResolvers<void>();
            gates.push(gate);
            await gate.promise;
            return { status: "pasted" };
          },
        }),
        { ...observeSpec, paste: pasteFence },
      );
      yield* take(1);
      yield* settled;
      const both = yield* Effect.forkChild(
        Effect.all(
          [session.steer(steerAt(null)), session.steer(steerAt(null))],
          {
            concurrency: "unbounded",
          },
        ),
      );
      for (let attempt = 0; attempt < 100 && started.length === 0; attempt++)
        yield* Effect.yieldNow;
      for (let attempt = 0; attempt < 100; attempt++) yield* Effect.yieldNow;
      expect(started).toHaveLength(1);
      gates[0]!.resolve();
      for (let attempt = 0; attempt < 1000 && started.length < 2; attempt++)
        yield* Effect.yieldNow;
      expect(started).toHaveLength(2);
      gates[1]!.resolve();
      expect(yield* Fiber.join(both)).toMatchObject([
        { status: "in-doubt", reason: "best-effort" },
        { status: "in-doubt", reason: "best-effort" },
      ]);
    }),
  );

  it.effect("close releases the watch and the handle and ends the stream", () =>
    Effect.gen(function* () {
      const files = fakeTranscriptFiles();
      files.create(transcriptPath, line({ id: "a", kind: "assistant" }));
      const { session, take, pull } = yield* openObserved(observation(files));
      yield* take(1);
      expect(files.watcherCount(transcriptPath)).toBe(1);
      const [first, second] = yield* Effect.all(
        [session.close, session.close],
        { concurrency: "unbounded" },
      );
      expect(first).toEqual({ status: "closed" });
      expect(second).toEqual({ status: "closed" });
      expect(files.watcherCount(transcriptPath)).toBe(0);
      expect(files.openHandles.size).toBe(0);
      expect(Exit.isFailure(yield* Effect.exit(pull))).toBe(true);
      expect(yield* session.steer(steerAt(null))).toEqual({ status: "closed" });
    }),
  );
});

describe("observed transcript facade", () => {
  it.effect("opens through createProviderAdapter and ends on close", () =>
    Effect.promise(async () => {
      const files = fakeTranscriptFiles();
      files.create(transcriptPath, line({ id: "a", kind: "assistant" }));
      const adapter = createProviderAdapter({
        provider,
        retainRaw,
        transcript: observation(files),
      });
      try {
        const opened = await adapter.observe(observeSpec);
        if (opened.status !== "opened") throw new Error(JSON.stringify(opened));
        expect(opened.session.mode).toBe("observe");
        const iterator = opened.session.events[Symbol.asyncIterator]();
        const first = await iterator.next();
        expect(first.done).toBe(false);
        expect(first.value && summary(first.value).id).toBe("a");
        const pending = iterator.next();
        expect(await opened.session.close()).toEqual({ status: "closed" });
        expect(await pending).toEqual({ done: true, value: undefined });
        expect(files.watcherCount(transcriptPath)).toBe(0);
      } finally {
        await adapter.dispose();
      }
    }),
  );

  it.effect("settles an aborted in-flight paste as in doubt", () =>
    Effect.promise(async () => {
      const files = fakeTranscriptFiles();
      files.create(transcriptPath, line({ id: "a", kind: "assistant" }));
      const entered = Promise.withResolvers<void>();
      const adapter = createProviderAdapter({
        provider,
        retainRaw,
        transcript: observation(files, {
          paste: () => {
            entered.resolve();
            return new Promise(() => {});
          },
        }),
      });
      try {
        const ready = files.nextIdentify();
        const opened = await adapter.observe({
          ...observeSpec,
          paste: pasteFence,
        });
        if (opened.status !== "opened") throw new Error(JSON.stringify(opened));
        await ready;
        const controller = new AbortController();
        const outcome = opened.session.steer(steerAt(null), controller.signal);
        await entered.promise;
        controller.abort();
        expect(await outcome).toMatchObject({
          status: "in-doubt",
          reason: "unknown",
          code: "paste-aborted",
        });
      } finally {
        await adapter.dispose();
      }
    }),
  );

  it.effect("rejects an aborted open and ends streams on dispose", () =>
    Effect.promise(async () => {
      const files = fakeTranscriptFiles();
      files.create(transcriptPath);
      const adapter = createProviderAdapter({
        provider,
        retainRaw,
        transcript: observation(files),
      });
      const aborted = new AbortController();
      aborted.abort();
      expect(adapter.observe(observeSpec, aborted.signal)).rejects.toThrow();
      const opened = await adapter.observe(observeSpec);
      if (opened.status !== "opened") throw new Error(JSON.stringify(opened));
      const iterator = opened.session.events[Symbol.asyncIterator]();
      const pending = iterator.next();
      await adapter.dispose();
      expect(await pending).toEqual({ done: true, value: undefined });
      expect(files.watcherCount(transcriptPath)).toBe(0);
      expect(await opened.session.close()).toEqual({ status: "closed" });
    }),
  );

  it.effect("closes a handle whose open resolves after session close", () =>
    Effect.promise(async () => {
      const openStarted = Promise.withResolvers<void>();
      const finishOpen = Promise.withResolvers<void>();
      let handleClosed = false;
      const reader: TranscriptReader = {
        identify: async () => undefined,
        open: async () => {
          openStarted.resolve();
          await finishOpen.promise;
          return {
            identity: { dev: 1, ino: 99 },
            stat: async () => ({ size: 0, modified: 0 }),
            read: async () => new Uint8Array(),
            close: async () => {
              handleClosed = true;
            },
          };
        },
        watch: () => ({ close: () => undefined }),
      };
      const adapter = createProviderAdapter({
        provider,
        retainRaw,
        transcript: { reader, decoder: () => lineDecoder(), pollMillis: 10 },
      });
      try {
        const opened = await adapter.observe(observeSpec);
        if (opened.status !== "opened") throw new Error(JSON.stringify(opened));
        await openStarted.promise;
        const closing = opened.session.close();
        finishOpen.resolve();
        expect(await closing).toEqual({ status: "closed" });
        expect(handleClosed).toBe(true);
      } finally {
        await adapter.dispose();
      }
    }),
  );

  it.effect("refuses observation without a transcript reader", () =>
    Effect.promise(async () => {
      const adapter = createProviderAdapter({ provider, retainRaw });
      try {
        expect(await adapter.observe(observeSpec)).toMatchObject({
          status: "refused",
          code: "observe-unavailable",
        });
      } finally {
        await adapter.dispose();
      }
    }),
  );
});

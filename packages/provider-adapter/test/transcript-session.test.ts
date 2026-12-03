import { describe, expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import { parseCanonicalEvent } from "@codecast/edge-contract";
import type { ProviderEvent, SteerRequest } from "@codecast/provider-contract";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { createProviderAdapter, type TranscriptObservation } from "../src";
import { ProviderAdapter, providerAdapterLayer } from "../src/effect";
import {
  documentDecoder,
  fakeTranscriptFiles,
  line,
  observation,
  observeSpec,
  pasteRecorder,
  transcriptPath,
} from "./transcript-fixture";

const provider = { agent: "gemini", version: "0.0.0" };
const retainRaw = () => {};

function openObserved(
  transcript: TranscriptObservation,
  spec: Parameters<
    Effect.Success<typeof ProviderAdapter>["observe"]
  >[0] = observeSpec,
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
    const settled = Effect.gen(function* () {
      for (let attempt = 0; attempt < 1000; attempt++) {
        if (session.getPosition().known) return;
        yield* Effect.yieldNow;
      }
      return yield* Effect.die(new Error("position never settled"));
    });
    return { session, pull, take, settled };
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

const steerAt = (turn: string | null, pane = 7): SteerRequest => ({
  expected: { run: 1, fencing_token: "fence", turn, pane_instance: pane },
  delivery_id: "delivery-1",
  authors: [{ kind: "person", id: "person-1" }],
  input: [{ type: "text", text: "hello" }],
});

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
      expect((yield* take(1)).map(summary)).toEqual([
        {
          kind: "message.assistant",
          seq: 3,
          turn: null,
          source: "observed",
          id: "c",
        },
      ]);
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
      expect((yield* take(2)).map((event) => summary(event).id)).toEqual([
        "a",
        "b",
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
      expect((yield* resumed.take(1)).map(summary)).toEqual([
        {
          kind: "message.assistant",
          seq: 3,
          turn: null,
          source: "observed",
          id: "c",
        },
      ]);

      const replay = yield* openObserved(observation(files), {
        ...observeSpec,
        afterSeq: 1,
        checkpoint: atOne,
      });
      expect(
        (yield* replay.take(2)).map((event) => [
          summary(event).seq,
          summary(event).id,
        ]),
      ).toEqual([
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
      expect(
        (yield* take(2)).map((event) => [
          summary(event).seq,
          summary(event).id,
        ]),
      ).toEqual([
        [2, "tail"],
        [3, "fresh"],
      ]);
      expect(files.closedHandles).toContain(oldHandle!);
      expect(files.openHandles.size).toBe(1);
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
      expect((yield* take(1)).map((event) => summary(event).id)).toEqual(["c"]);
    }),
  );

  it.effect("reopens the path after it appears and after a read failure", () =>
    Effect.gen(function* () {
      const files = fakeTranscriptFiles();
      const { take } = yield* openObserved(observation(files));
      files.create(transcriptPath, line({ id: "a", kind: "assistant" }), true);
      yield* TestClock.adjust(50);
      expect((yield* take(1)).map((event) => summary(event).id)).toEqual(["a"]);
      files.failNextReads(1);
      files.append(transcriptPath, line({ id: "b", kind: "assistant" }));
      yield* TestClock.adjust(50);
      expect(
        (yield* take(1)).map((event) => [
          summary(event).seq,
          summary(event).id,
        ]),
      ).toEqual([[2, "b"]]);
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
        { ...observeSpec, paste: { pane_instance: 7, fencing_token: "fence" } },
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
      expect(yield* session.steer(steerAt(null, 8))).toEqual({
        status: "stale",
        observed: { kind: "terminal", run: 1, pane_instance: 7 },
      });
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
      expect(
        yield* session.interrupt({
          expected: { run: 1, fencing_token: "fence", turn: "t1" },
        }),
      ).toEqual({ status: "unsupported", requires: "interrupt" });
      expect(
        yield* session.answer({
          expected: { run: 1, fencing_token: "fence", prompt_id: "p" },
          by: { kind: "person", id: "person-1" },
          answer: { decision: "allow" },
        }),
      ).toEqual({ status: "unsupported", requires: "prompts" });
    }),
  );

  it.effect("refuses paste without a bound pane", () =>
    Effect.gen(function* () {
      const files = fakeTranscriptFiles();
      files.create(transcriptPath);
      const { session } = yield* openObserved(observation(files));
      expect(yield* session.steer(steerAt(null))).toEqual({
        status: "unsupported",
        requires: "paste-target",
      });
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
      expect(
        (yield* take(1)).map((event) => [
          summary(event).seq,
          summary(event).id,
        ]),
      ).toEqual([[2, "b"]]);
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

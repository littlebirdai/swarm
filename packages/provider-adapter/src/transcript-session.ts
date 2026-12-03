import type {
  AnswerRequest,
  CloseOutcome,
  ControlOutcome,
  DeliveryOutcome,
  InterruptRequest,
  SteerRequest,
} from "@codecast/provider-contract";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { closed, inDoubt, refused, unsupported } from "./options";
import { diagnostic, makeProviderEvents } from "./provider-events";
import { AdapterError, processError } from "./provider-process";
import {
  anchorLimit,
  decodeCheckpoint,
  documentStart,
  encodeCheckpoint,
  recordWindow,
  sameFile,
  type TranscriptCheckpoint,
  type TranscriptEntry,
  type TranscriptFileIdentity,
  type TranscriptFileState,
  type TranscriptHandle,
  type TranscriptObservation,
  type TranscriptObserveSpec,
  type TranscriptPasteResult,
  type TranscriptWatch,
} from "./transcript-source";

const headBytes = 64;
export const maxLineBytes = 8 * 1024 * 1024;
export const maxDocumentBytes = 64 * 1024 * 1024;
const checkpointHistory = 256;
const defaultPollMillis = 1000;

type Position = Omit<TranscriptCheckpoint, "v" | "recent">;

const describe = (cause: unknown) =>
  diagnostic(cause instanceof Error ? cause.message : String(cause));

const io = <A>(code: string, run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => processError(code, describe(cause) || code, cause),
  });

function toBase64(bytes: Uint8Array) {
  return Buffer.from(bytes).toString("base64");
}

function splitLines(bytes: Uint8Array) {
  const lines: { text: string; end: number }[] = [];
  const decoder = new TextDecoder();
  let start = 0;
  for (let index = 0; index < bytes.length; index++) {
    if (bytes[index] !== 0x0a) continue;
    const end = index > start && bytes[index - 1] === 0x0d ? index - 1 : index;
    lines.push({
      text: decoder.decode(bytes.subarray(start, end)),
      end: index + 1,
    });
    start = index + 1;
  }
  return lines;
}

function untilAborted<A>(work: Promise<A>, signal: AbortSignal | undefined) {
  if (!signal) return work;
  return new Promise<A>((resolve, reject) => {
    const abort = () => reject(new Error("The caller aborted the paste"));
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

export const openTranscript = Effect.fn("transcript.open")(function* (
  observation: TranscriptObservation,
  spec: TranscriptObserveSpec,
  scope: Scope.Closeable,
) {
  const resumed =
    spec.checkpoint === undefined
      ? undefined
      : decodeCheckpoint(spec.checkpoint);
  if (spec.checkpoint !== undefined && resumed === undefined)
    return yield* processError(
      "checkpoint-invalid",
      "Transcript checkpoint cannot be decoded",
    );
  if (resumed && resumed.seq !== spec.afterSeq)
    return yield* processError(
      "checkpoint-mismatch",
      `Transcript checkpoint is at ${resumed.seq}, not ${spec.afterSeq}`,
    );

  const { reader } = observation;
  const decoder = observation.decoder(spec, { turn: resumed?.turn ?? null });
  const clock = yield* Clock.Clock;
  const events = yield* makeProviderEvents("transcript");
  events.open();
  const wake = yield* Queue.sliding<void>(1);
  const window = recordWindow();
  const pasting = Semaphore.makeUnsafe(1);

  let ended = false;
  let handle: TranscriptHandle | undefined;
  let lingering: TranscriptHandle | undefined;
  let watch: TranscriptWatch | undefined;
  let identity: TranscriptFileIdentity | undefined = resumed?.identity;
  let offset = resumed?.offset ?? 0;
  let head = resumed?.head ?? "";
  let turn = resumed?.turn ?? null;
  let anchors: string[] = [...(resumed?.anchors ?? [])];
  let positionKnown = false;
  let seq = spec.afterSeq;
  let changes = 0;
  let documentMark:
    | { generation: number; size: number; modified: number }
    | undefined;
  let pasteSettled: Promise<unknown> = Promise.resolve();
  for (const id of resumed?.recent ?? []) window.add(id, spec.afterSeq);

  const pending = new Map<number, Position>();
  const delivered: Position[] = resumed ? [resumed] : [];

  function markDelivered(eventSeq: number) {
    const position = pending.get(eventSeq);
    if (!position) return;
    for (const key of pending.keys()) if (key <= eventSeq) pending.delete(key);
    delivered.push(position);
    if (delivered.length > checkpointHistory) delivered.shift();
  }

  function checkpointAt(at: number) {
    let match: Position | undefined;
    for (const position of delivered) if (position.seq <= at) match = position;
    if (!match || match.seq !== at) return undefined;
    return encodeCheckpoint({ v: 1, ...match, recent: window.through(at) });
  }

  function trackAnchor(id: string) {
    if (decoder.framing !== "document") return;
    anchors.push(id);
    if (anchors.length > anchorLimit) anchors = anchors.slice(-anchorLimit);
  }

  const emitEntry = Effect.fn("transcript.emit")(function* (
    entry: TranscriptEntry,
    cursor: number,
  ) {
    if (ended || !identity) return;
    if (window.has(entry.id)) return trackAnchor(entry.id);
    yield* events.awaitSpace();
    if (ended) return;
    if (entry.payload.kind === "turn.started") turn = entry.turn;
    if (entry.payload.kind === "turn.ended") turn = null;
    seq += 1;
    window.add(entry.id, seq);
    trackAnchor(entry.id);
    pending.set(seq, {
      seq,
      identity,
      offset: cursor,
      head,
      turn,
      anchors: [...anchors],
    });
    const oldest = pending.keys().next();
    if (pending.size > checkpointHistory && !oldest.done)
      pending.delete(oldest.value);
    events.emit({
      ...entry.payload,
      v: 1,
      source: "observed",
      session: spec.session,
      run: spec.run,
      at: clock.currentTimeMillisUnsafe(),
      turn: entry.turn,
      seq,
    });
    if (entry.payload.kind === "session.ended") {
      ended = true;
      positionKnown = false;
      yield* events.end;
    }
  });

  const reset = () => {
    offset = 0;
    head = "";
    documentMark = undefined;
    decoder.reset?.();
  };

  const verifyHead = Effect.fn("transcript.verifyHead")(function* (
    file: TranscriptHandle,
    size: number,
  ) {
    if (size === 0) return reset();
    const bytes = yield* io("transcript-read", (signal) =>
      file.read(0, Math.min(headBytes, size), signal),
    );
    const stored = Buffer.from(head, "base64");
    if (
      stored.length > bytes.length ||
      !stored.equals(bytes.subarray(0, stored.length))
    )
      reset();
    head = toBase64(bytes);
  });

  const drainLines = Effect.fn("transcript.drainLines")(function* (
    file: TranscriptHandle,
    size: number,
  ) {
    while (offset < size && !ended) {
      const bytes = yield* io("transcript-read", (signal) =>
        file.read(offset, Math.min(size - offset, maxLineBytes + 1), signal),
      );
      const lines = splitLines(bytes);
      if (lines.length === 0) {
        if (bytes.length > maxLineBytes)
          return yield* processError(
            "transcript-line-overflow",
            `Transcript line exceeds ${maxLineBytes} bytes`,
          );
        return;
      }
      const base = offset;
      for (const line of lines) {
        const start = offset;
        const end = base + line.end;
        const entries = decoder.decode(line.text, { offset: start });
        for (const [index, entry] of entries.entries())
          yield* emitEntry(entry, index === entries.length - 1 ? end : start);
        if (ended) return;
        offset = end;
      }
    }
  });

  const drainDocument = Effect.fn("transcript.drainDocument")(function* (
    file: TranscriptHandle,
    state: TranscriptFileState,
  ) {
    const generation = changes;
    if (
      documentMark &&
      documentMark.generation === generation &&
      documentMark.size === state.size &&
      documentMark.modified === state.modified
    )
      return;
    if (state.size > maxDocumentBytes)
      return yield* processError(
        "transcript-document-overflow",
        `Transcript document exceeds ${maxDocumentBytes} bytes`,
      );
    const bytes = yield* io("transcript-read", (signal) =>
      file.read(0, state.size, signal),
    );
    const entries = decoder.decode(new TextDecoder().decode(bytes), {
      offset: 0,
    });
    for (const entry of entries.slice(documentStart(entries, anchors))) {
      yield* emitEntry(entry, bytes.length);
      if (ended) return;
    }
    offset = bytes.length;
    documentMark = {
      generation,
      size: state.size,
      modified: state.modified,
    };
  });

  const drain = Effect.fn("transcript.drain")(function* (
    file: TranscriptHandle,
  ) {
    const state = yield* io("transcript-read", (signal) => file.stat(signal));
    if (state.size < offset) reset();
    yield* verifyHead(file, state.size);
    if (decoder.framing === "document")
      return yield* drainDocument(file, state);
    yield* drainLines(file, state.size);
  });

  const closeQuietly = (file: TranscriptHandle) =>
    Effect.ignore(io("transcript-close", () => file.close()));

  const release = Effect.fn("transcript.release")(function* () {
    const file = handle;
    handle = undefined;
    if (file) yield* closeQuietly(file);
  });

  const attach = Effect.fn("transcript.attach")(function* () {
    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const opened = yield* io("transcript-open", (signal) =>
          reader.open(spec.transcript, signal),
        );
        if (!opened) return undefined;
        if (ended) {
          yield* closeQuietly(opened);
          return undefined;
        }
        if (!sameFile(identity, opened.identity)) {
          identity = opened.identity;
          reset();
        }
        handle = opened;
        return opened;
      }),
    );
  });

  const pump = Effect.fn("transcript.pump")(function* () {
    const file = handle ?? (yield* attach());
    if (!file) {
      positionKnown = false;
      return;
    }
    yield* drain(file);
    if (ended) return;
    positionKnown = true;
    const current = yield* io("transcript-identify", (signal) =>
      reader.identify(spec.transcript, signal),
    );
    if (current === undefined || sameFile(current, file.identity)) return;
    positionKnown = false;
    yield* drain(file);
    yield* release();
    const next = yield* attach();
    if (!next) return;
    yield* drain(next);
    if (!ended) positionKnown = true;
  });

  const settle = Effect.fn("transcript.settle")(function* () {
    const result = yield* Effect.result(pump());
    if (result._tag === "Success") return;
    positionKnown = false;
    if (result.failure.code.endsWith("-overflow")) return yield* result.failure;
    yield* release();
  });

  let teardownOutcome: CloseOutcome = closed;
  let scopeClosed = false;
  const teardown = Effect.gen(function* () {
    ended = true;
    positionKnown = false;
    yield* events.unsubscribe;
    let failure: AdapterError | undefined;
    const current = watch;
    if (current) {
      const result = yield* Effect.result(
        io("transcript-watch-close", async () => current.close()),
      );
      if (result._tag === "Success") watch = undefined;
      else failure = result.failure;
    }
    const file = handle ?? lingering;
    handle = undefined;
    lingering = undefined;
    if (file) {
      const result = yield* Effect.result(
        io("transcript-close", () => file.close()),
      );
      if (result._tag === "Failure") {
        lingering = file;
        failure ??= result.failure;
      }
    }
    const outcome: CloseOutcome = failure
      ? { status: "failed", code: failure.code, message: failure.message }
      : closed;
    teardownOutcome = outcome;
    return outcome;
  });

  yield* Effect.uninterruptible(
    Effect.try({
      try: () =>
        reader.watch(spec.transcript, () => {
          changes += 1;
          Queue.offerUnsafe(wake, undefined);
        }),
      catch: (cause) =>
        processError("transcript-watch", describe(cause) || "watch", cause),
    }).pipe(
      Effect.tap((created) => {
        watch = created;
        return Scope.addFinalizer(
          scope,
          Effect.sync(() => {
            scopeClosed = true;
          }).pipe(Effect.andThen(teardown), Effect.asVoid),
        );
      }),
    ),
  );

  const pollMillis = observation.pollMillis ?? defaultPollMillis;
  const loop = Effect.gen(function* () {
    while (!ended) {
      yield* settle();
      if (ended) return;
      yield* Queue.take(wake).pipe(Effect.timeoutOption(pollMillis));
    }
  }).pipe(
    Effect.catchCause((cause) => {
      const already = ended;
      ended = true;
      positionKnown = false;
      return already ? Effect.void : events.fail(cause);
    }),
  );
  yield* Effect.forkIn(loop, scope);

  let confirmed = false;
  let attempt: Deferred.Deferred<CloseOutcome> | undefined;
  const close: Effect.Effect<CloseOutcome> = Effect.uninterruptible(
    Effect.suspend(() => {
      if (confirmed) return Effect.succeed<CloseOutcome>(closed);
      if (attempt) return Deferred.await(attempt);
      const current = Deferred.makeUnsafe<CloseOutcome>();
      attempt = current;
      const run = scopeClosed
        ? teardown
        : Effect.sync(() => {
            ended = true;
          }).pipe(
            Effect.andThen(Scope.close(scope, Exit.void)),
            Effect.andThen(Effect.sync(() => teardownOutcome)),
          );
      return run.pipe(
        Effect.onExit((exit) => {
          confirmed = Exit.isSuccess(exit) && exit.value.status === "closed";
          attempt = undefined;
          return Deferred.done(current, exit);
        }),
      );
    }),
  );

  const settlePaste = (
    result:
      | { readonly _tag: "Success"; readonly success: TranscriptPasteResult }
      | { readonly _tag: "Failure"; readonly failure: AdapterError },
    signal: AbortSignal | undefined,
  ): DeliveryOutcome => {
    if (result._tag === "Failure")
      return signal?.aborted
        ? inDoubt("unknown", "paste-aborted", "The caller aborted the paste")
        : inDoubt("unknown", result.failure.code, result.failure.message);
    const outcome = result.success;
    if (outcome.status === "pane-changed")
      return {
        status: "stale",
        observed: {
          kind: "terminal",
          run: spec.run,
          pane_instance: outcome.pane_instance,
        },
      };
    if (outcome.status === "failed")
      return inDoubt("unknown", outcome.code, diagnostic(outcome.message));
    return inDoubt(
      "best-effort",
      "paste-unconfirmed",
      "A pane paste cannot prove which delivery the agent consumed",
    );
  };

  const position = (
    expected: SteerRequest["expected"],
  ): DeliveryOutcome | undefined => {
    if (ended) return closed;
    if (!positionKnown)
      return refused(
        "position-unknown",
        "The transcript has not proven an idle position",
      );
    if (expected.turn !== null && expected.turn === turn)
      return unsupported("steer-mid-turn");
    if (expected.turn !== turn)
      return { status: "stale", observed: { kind: "turn", turn } };
    return undefined;
  };

  const steer = Effect.fn("transcript.steer")(function* (
    request: SteerRequest,
    signal?: AbortSignal,
  ) {
    if (ended) return closed as DeliveryOutcome;
    const paste = observation.paste;
    const fence = spec.paste;
    if (!fence || !paste) return unsupported("paste-target");
    const { expected } = request;
    if (
      expected.run !== spec.run ||
      expected.fencing_token !== fence.fencing_token
    )
      return { status: "stale", observed: { kind: "turn", turn } } as const;
    if (expected.pane_instance !== fence.pane_instance)
      return {
        status: "stale",
        observed: {
          kind: "terminal",
          run: spec.run,
          pane_instance: fence.pane_instance,
        },
      } as const;
    if (!decoder.provesTurns)
      return refused(
        "position-unknown",
        "This transcript does not prove turn boundaries",
      );
    const texts: string[] = [];
    for (const part of request.input) {
      if (part.type !== "text")
        return refused("paste-text-only", "A pane paste accepts text only");
      texts.push(part.text);
    }
    const text = texts.join("\n");
    if (text.trim().length === 0)
      return refused("paste-empty", "A pane paste needs text");
    return yield* Semaphore.withPermit(
      pasting,
      Effect.gen(function* () {
        yield* Effect.promise(() => pasteSettled);
        const blocked = position(expected);
        if (blocked) return blocked;
        if (signal?.aborted)
          return refused("aborted", "The caller aborted before the paste");
        const work = yield* Effect.sync(() =>
          paste(
            {
              session: spec.session,
              run: spec.run,
              pane_instance: fence.pane_instance,
              fencing_token: fence.fencing_token,
              text,
            },
            signal ?? new AbortController().signal,
          ),
        );
        pasteSettled = work.then(
          () => undefined,
          () => undefined,
        );
        const result = yield* Effect.result(
          io("paste-failed", () => untilAborted(work, signal)),
        );
        return settlePaste(result, signal);
      }),
    );
  });

  return {
    mode: "observe" as const,
    events: events.events.pipe(
      Stream.tap((event) =>
        Effect.sync(() => {
          if ("seq" in event) markDelivered(event.seq);
        }),
      ),
    ),
    unsubscribe: events.unsubscribe,
    steer: (
      request: SteerRequest,
      signal?: AbortSignal,
    ): Effect.Effect<DeliveryOutcome> => steer(request, signal),
    interrupt: (
      _request: InterruptRequest,
    ): Effect.Effect<ControlOutcome<"turn">> =>
      Effect.sync(() => (ended ? closed : unsupported("interrupt"))),
    answer: (
      _request: AnswerRequest,
    ): Effect.Effect<ControlOutcome<"prompt">> =>
      Effect.sync(() => (ended ? closed : unsupported("prompts"))),
    close,
    getCheckpoint: () => {
      const latest = delivered.at(-1);
      return latest ? checkpointAt(latest.seq) : undefined;
    },
    checkpointAt,
    getPosition: () => ({ known: positionKnown, turn }),
  };
});

export type TranscriptSession = Effect.Success<
  ReturnType<typeof openTranscript>
>;

export const transcriptOpenError = (error: AdapterError) =>
  error.code.startsWith("checkpoint-") || error.code === "transcript-watch"
    ? refused(error.code, error.message)
    : inDoubt("unknown", error.code, error.message);

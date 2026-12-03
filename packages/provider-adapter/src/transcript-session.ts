import type {
  AnswerRequest,
  CloseOutcome,
  ControlOutcome,
  DeliveryOutcome,
  InterruptRequest,
  SteerRequest,
} from "@codecast/provider-contract";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { closed, inDoubt, refused, unsupported } from "./options";
import { makeProviderEvents } from "./provider-events";
import { AdapterError, processError } from "./provider-process";
import {
  decodeCheckpoint,
  encodeCheckpoint,
  recordWindow,
  sameFile,
  type TranscriptCheckpoint,
  type TranscriptEntry,
  type TranscriptFileIdentity,
  type TranscriptHandle,
  type TranscriptObservation,
  type TranscriptObserveSpec,
} from "./transcript-source";

const headBytes = 64;
const readChunkBytes = 1024 * 1024;
export const maxLineBytes = 8 * 1024 * 1024;
export const maxDocumentBytes = 64 * 1024 * 1024;
const checkpointHistory = 256;
const defaultPollMillis = 1000;

type Position = Omit<TranscriptCheckpoint, "v" | "recent">;

const io = <A>(code: string, run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      processError(
        code,
        cause instanceof Error ? cause.message : String(cause),
        cause,
      ),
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

  let ended = false;
  let handle: TranscriptHandle | undefined;
  let identity: TranscriptFileIdentity | undefined = resumed?.identity;
  let offset = resumed?.offset ?? 0;
  let head = resumed?.head ?? "";
  let turn = resumed?.turn ?? null;
  let positionKnown = resumed !== undefined;
  let seq = spec.afterSeq;
  let changes = 0;
  let readGeneration = -1;
  let releaseFailure: AdapterError | undefined;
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

  const emitEntry = Effect.fn("transcript.emit")(function* (
    entry: TranscriptEntry,
    cursor: number,
  ) {
    if (window.has(entry.id) || !identity) return;
    yield* events.awaitSpace();
    if (ended) return;
    if (entry.payload.kind === "turn.started") turn = entry.turn;
    if (entry.payload.kind === "turn.ended") turn = null;
    seq += 1;
    window.add(entry.id, seq);
    pending.set(seq, { seq, identity, offset: cursor, head, turn });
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
  });

  const emitAll = Effect.fn("transcript.emitAll")(function* (
    entries: readonly TranscriptEntry[],
    start: number,
    end: number,
  ) {
    for (const [index, entry] of entries.entries())
      yield* emitEntry(entry, index === entries.length - 1 ? end : start);
  });

  const reset = () => {
    offset = 0;
    head = "";
    readGeneration = -1;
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
        const end = base + line.end;
        yield* emitAll(decoder.decode(line.text), offset, end);
        if (ended) return;
        offset = end;
      }
    }
  });

  const drainDocument = Effect.fn("transcript.drainDocument")(function* (
    file: TranscriptHandle,
    size: number,
  ) {
    const generation = changes;
    if (readGeneration === generation && size === offset) return;
    if (size > maxDocumentBytes)
      return yield* processError(
        "transcript-document-overflow",
        `Transcript document exceeds ${maxDocumentBytes} bytes`,
      );
    const bytes = yield* io("transcript-read", (signal) =>
      file.read(0, size, signal),
    );
    yield* emitAll(
      decoder.decode(new TextDecoder().decode(bytes)),
      0,
      bytes.length,
    );
    if (ended) return;
    offset = bytes.length;
    readGeneration = generation;
  });

  const drain = Effect.fn("transcript.drain")(function* (
    file: TranscriptHandle,
  ) {
    const size = yield* io("transcript-read", (signal) => file.size(signal));
    if (size < offset) reset();
    yield* verifyHead(file, size);
    if (decoder.framing === "document") return yield* drainDocument(file, size);
    yield* drainLines(file, size);
  });

  const release = Effect.fn("transcript.release")(function* () {
    const file = handle;
    handle = undefined;
    if (!file) return;
    const result = yield* Effect.result(
      io("transcript-close", () => file.close()),
    );
    if (result._tag === "Failure") releaseFailure = result.failure;
  });

  const attach = Effect.fn("transcript.attach")(function* () {
    const opened = yield* io("transcript-open", (signal) =>
      reader.open(spec.transcript, signal),
    );
    if (!opened) return undefined;
    if (!sameFile(identity, opened.identity)) {
      identity = opened.identity;
      reset();
    }
    handle = opened;
    return opened;
  });

  const pump = Effect.fn("transcript.pump")(function* () {
    const file = handle ?? (yield* attach());
    if (!file) return;
    yield* drain(file);
    const current = yield* io("transcript-identify", (signal) =>
      reader.identify(spec.transcript, signal),
    );
    if (current === undefined || sameFile(current, file.identity)) return;
    yield* drain(file);
    yield* release();
    const next = yield* attach();
    if (next) yield* drain(next);
  });

  const settle = Effect.fn("transcript.settle")(function* () {
    const result = yield* Effect.result(pump());
    if (result._tag === "Success") {
      if (handle) positionKnown = true;
      return;
    }
    if (result.failure.code.endsWith("-overflow")) return yield* result.failure;
    yield* release();
  });

  const pollMillis = observation.pollMillis ?? defaultPollMillis;
  const watch = reader.watch(spec.transcript, () => {
    changes += 1;
    Queue.offerUnsafe(wake, undefined);
  });
  yield* Scope.addFinalizer(
    scope,
    Effect.sync(() => {
      ended = true;
      watch.close();
    }).pipe(Effect.andThen(release()), Effect.andThen(events.end)),
  );

  const loop = Effect.forever(
    settle().pipe(
      Effect.andThen(
        Queue.take(wake).pipe(Effect.timeoutOption(pollMillis), Effect.asVoid),
      ),
    ),
  ).pipe(
    Effect.catchCause((cause) => (ended ? Effect.void : events.fail(cause))),
  );
  yield* Effect.forkIn(loop, scope);

  const close: Effect.Effect<CloseOutcome> = yield* Effect.cached(
    Effect.uninterruptible(
      Effect.sync(() => {
        ended = true;
      }).pipe(
        Effect.andThen(Scope.close(scope, Exit.void)),
        Effect.andThen(
          Effect.sync((): CloseOutcome =>
            releaseFailure
              ? {
                  status: "failed",
                  code: releaseFailure.code,
                  message: releaseFailure.message,
                }
              : closed,
          ),
        ),
      ),
    ),
  );

  const steer = Effect.fn("transcript.steer")(function* (
    request: SteerRequest,
  ) {
    if (ended) return closed as DeliveryOutcome;
    const paste = observation.paste;
    if (!spec.paste || !paste) return unsupported("paste-target");
    const { expected } = request;
    if (
      expected.run !== spec.run ||
      expected.fencing_token !== spec.paste.fencing_token ||
      expected.pane_instance !== spec.paste.pane_instance
    )
      return {
        status: "stale",
        observed: {
          kind: "terminal",
          run: spec.run,
          pane_instance: spec.paste.pane_instance,
        },
      } as const;
    if (!positionKnown)
      return refused(
        "position-unknown",
        "The transcript has not proven an idle position",
      );
    if (expected.turn !== null && expected.turn === turn)
      return unsupported("steer-mid-turn");
    if (expected.turn !== turn)
      return { status: "stale", observed: { kind: "turn", turn } } as const;
    const texts: string[] = [];
    for (const part of request.input) {
      if (part.type !== "text")
        return refused("paste-text-only", "A pane paste accepts text only");
      texts.push(part.text);
    }
    const text = texts.join("\n");
    if (text.trim().length === 0)
      return refused("paste-empty", "A pane paste needs text");
    const fence = spec.paste;
    const result = yield* Effect.result(
      Effect.suspend(() =>
        ended
          ? Effect.succeed(undefined)
          : io("paste-failed", (signal) =>
              paste(
                {
                  session: spec.session,
                  run: spec.run,
                  pane_instance: fence.pane_instance,
                  fencing_token: fence.fencing_token,
                  text,
                },
                signal,
              ),
            ),
      ),
    );
    if (result._tag === "Failure")
      return inDoubt("unknown", result.failure.code, result.failure.message);
    const outcome = result.success;
    if (outcome === undefined) return closed;
    if (outcome.status === "pane-changed")
      return {
        status: "stale",
        observed: {
          kind: "terminal",
          run: spec.run,
          pane_instance: outcome.pane_instance,
        },
      } as const;
    if (outcome.status === "failed")
      return inDoubt("unknown", outcome.code, outcome.message);
    return inDoubt(
      "best-effort",
      "paste-unconfirmed",
      "A pane paste cannot prove which delivery the agent consumed",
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
    steer: (request: SteerRequest): Effect.Effect<DeliveryOutcome> =>
      steer(request),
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
  error.code.startsWith("checkpoint-")
    ? refused(error.code, error.message)
    : inDoubt("unknown", error.code, error.message);

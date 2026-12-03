import { expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import {
  createTranscriptBatchWriter,
  TRANSCRIPT_PENDING_GLOBAL_BYTES,
  TRANSCRIPT_PENDING_GLOBAL_ROWS,
  type PendingTranscriptRow,
  type TranscriptSyncLike,
} from "../src/batch-writer";

type Message = { uuid?: string; role: string; content: string };
type Row = PendingTranscriptRow & { role: string; content: string };
type Pending = Record<string, Row[]>;

const FILE = "/t/a.jsonl";

function writer(rowWeight: number) {
  const failures: string[] = [];
  const weighed: object[] = [];
  const built = createTranscriptBatchWriter<
    Message,
    Row,
    TranscriptSyncLike<unknown>
  >({
    pendingRows: 4,
    log: () => {},
    checkDeadline: () => {},
    serialize: (_key, run) => run(),
    ingestRecord: () => undefined,
    retainedWeight: async (row) => {
      weighed.push(row);
      return rowWeight;
    },
    toPendingRow: (message, filePath, fileSize) => ({
      ...message,
      filePath,
      fileSize,
    }),
    mapForSync: (message) => message,
    stat: async () => null,
    isAuthExpiredError: () => false,
    handleAuthFailure: () => true,
    resetAuthFailureCount: () => {},
    saveConversationCache: () => {},
    cachedSessionFor: () => undefined,
    onConversationCreated: () => {},
    markRetry: () => {},
    clearRetry: () => {},
    noteFailure: (_session, reason) => failures.push(reason),
    assertAuthority: () => {},
    wake: () => {},
    defer: () => {},
  });
  const refusals = () =>
    failures.filter((reason) => reason === "pending global capacity refused")
      .length;
  return { writer: built, weighed, refusals };
}

const messages = (session: string, count: number): Message[] =>
  Array.from({ length: count }, (_, index) => ({
    uuid: `${session}-${index}`,
    role: "assistant",
    content: "x",
  }));

const retain = (
  target: ReturnType<typeof writer>["writer"],
  pending: Pending,
  session: string,
  count = 4,
) =>
  Effect.promise(() =>
    target.retainPending(pending, session, messages(session, count), FILE, 1),
  );

it.effect(
  "the global row cap holds across sessions and frees as sessions drain",
  () =>
    Effect.gen(function* () {
      const { writer: target, weighed, refusals } = writer(10);
      const pending: Pending = {};
      const sessions = TRANSCRIPT_PENDING_GLOBAL_ROWS / 4;
      for (let index = 0; index < sessions; index++)
        yield* retain(target, pending, `s${index}`);
      expect(Object.keys(pending)).toHaveLength(sessions);
      expect(refusals()).toBe(0);
      expect(weighed).toHaveLength(TRANSCRIPT_PENDING_GLOBAL_ROWS);

      yield* retain(target, pending, "overflow", 1);
      expect(pending.overflow).toBeUndefined();
      expect(refusals()).toBe(1);

      yield* retain(target, pending, "s0");
      expect(pending.s0).toHaveLength(4);
      expect(refusals()).toBe(1);

      target.publishPending(pending, "s1", []);
      yield* retain(target, pending, "overflow", 4);
      expect(pending.overflow).toHaveLength(4);

      const remaining = pending.s2!;
      target.retirePending(pending, "s2", new Set(remaining.slice(0, 2)));
      expect(pending.s2).toHaveLength(2);
      yield* retain(target, pending, "late", 2);
      expect(pending.late).toHaveLength(2);
      yield* retain(target, pending, "later", 1);
      expect(pending.later).toBeUndefined();
      expect(refusals()).toBe(2);
    }),
  60_000,
);

it.effect("the global byte cap counts every session's retained rows", () =>
  Effect.gen(function* () {
    const rowWeight = 400_000;
    const { writer: target, refusals } = writer(rowWeight);
    const pending: Pending = {};
    const perRow = rowWeight + 2 * FILE.length + 1024;
    const perSession = perRow * 4;
    const fits = Math.floor(TRANSCRIPT_PENDING_GLOBAL_BYTES / perSession);
    for (let index = 0; index < fits; index++)
      yield* retain(target, pending, `s${index}`);
    expect(Object.keys(pending)).toHaveLength(fits);
    expect(refusals()).toBe(0);
    yield* retain(target, pending, "overflow");
    expect(pending.overflow).toBeUndefined();
    expect(refusals()).toBe(1);
    target.publishPending(pending, "s0", []);
    yield* retain(target, pending, "overflow");
    expect(pending.overflow).toHaveLength(4);
  }),
);

it.effect("rows already pending before the first retain are counted", () =>
  Effect.gen(function* () {
    const { writer: target, refusals } = writer(10);
    const pending: Pending = {};
    for (let index = 0; index < TRANSCRIPT_PENDING_GLOBAL_ROWS; index++) {
      const session = `seed${Math.floor(index / 4)}`;
      (pending[session] ??= []).push({
        uuid: `seed-${index}`,
        role: "assistant",
        content: "x",
        filePath: FILE,
        fileSize: 1,
      });
    }
    yield* retain(target, pending, "fresh", 1);
    expect(pending.fresh).toBeUndefined();
    expect(refusals()).toBe(1);
  }),
);

it.effect(
  "rows published without a recorded weight count toward the global byte cap",
  () =>
    Effect.gen(function* () {
      const rowWeight = 400_000;
      const { writer: target, refusals } = writer(rowWeight);
      const pending: Pending = {};
      yield* retain(target, pending, "s0", 1);
      expect(pending.s0).toHaveLength(1);
      const unweighed = Math.ceil(TRANSCRIPT_PENDING_GLOBAL_BYTES / rowWeight);
      for (let index = 0; index < unweighed / 4; index++)
        target.publishPending(
          pending,
          `external${index}`,
          Array.from({ length: 4 }, (_, row) => ({
            uuid: `external-${index}-${row}`,
            role: "assistant",
            content: "x",
            filePath: FILE,
            fileSize: 1,
          })),
        );
      yield* retain(target, pending, "fresh", 1);
      expect(pending.fresh).toBeUndefined();
      expect(refusals()).toBe(1);
    }),
);

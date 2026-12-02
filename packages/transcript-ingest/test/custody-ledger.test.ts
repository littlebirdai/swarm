import { expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import {
  TRANSCRIPT_RECEIPT_ROWS,
  TranscriptCustodyLedger,
  type CustodyFileStat,
} from "../src/custody-ledger";

const entry = (key: string, file = "/t/a.jsonl") => ({
  key,
  signature: `sig-${key}`,
  file,
  identity: JSON.stringify([1, 2, 3]),
  size: 10,
});

function ledger(stats: Map<string, CustodyFileStat | null> = new Map()) {
  const refused: Array<[string, string]> = [];
  const custody = new TranscriptCustodyLedger(
    (sessionId, kind) => refused.push([sessionId, kind]),
    async (file) => stats.get(file) ?? null,
  );
  return { custody, refused };
}

it.effect("accepting a reservation moves its rows from reserved to held", () =>
  Effect.sync(() => {
    const { custody } = ledger();
    const reservation = custody.reserve("s1", "c1", [
      entry("a"),
      undefined,
      entry("b"),
    ])!;
    expect(custody.stats()).toMatchObject({ receipts: 0, reserved: 2 });
    reservation.accept([0]);
    expect(custody.has("c1", "a", "sig-a")).toBe(true);
    expect(custody.has("c1", "b", "sig-b")).toBe(false);
    reservation.release();
    expect(custody.stats()).toMatchObject({ receipts: 1, reserved: 0 });
    reservation.accept();
    expect(custody.has("c1", "b", "sig-b")).toBe(false);
  }),
);

it.effect("a reservation over the owner cap is refused and holds nothing", () =>
  Effect.sync(() => {
    const { custody, refused } = ledger();
    const entries = Array.from(
      { length: TRANSCRIPT_RECEIPT_ROWS + 1 },
      (_, i) => entry(`k${i}`),
    );
    expect(custody.reserve("s1", "c1", entries)).toBeNull();
    expect(refused).toEqual([["s1", "receipt"]]);
    expect(custody.stats()).toEqual({ receipts: 0, reserved: 0, bytes: 0 });
  }),
);

it.effect(
  "an accepted key is not reserved again for the same conversation",
  () =>
    Effect.sync(() => {
      const { custody } = ledger();
      custody.reserve("s1", "c1", [entry("a")])!.accept();
      const again = custody.reserve("s1", "c1", [entry("a")])!;
      expect(custody.stats().reserved).toBe(0);
      again.release();
      expect(custody.stats().receipts).toBe(1);
    }),
);

it.effect("prune drops receipts whose source file is gone or shrank", () =>
  Effect.gen(function* () {
    const stats = new Map<string, CustodyFileStat | null>([
      ["/t/kept.jsonl", { dev: 1, ino: 2, birthtimeMs: 3, size: 50 }],
      ["/t/shrunk.jsonl", { dev: 1, ino: 2, birthtimeMs: 3, size: 1 }],
    ]);
    const { custody } = ledger(stats);
    custody
      .reserve("s1", "c1", [
        entry("kept", "/t/kept.jsonl"),
        entry("shrunk", "/t/shrunk.jsonl"),
        entry("gone", "/t/gone.jsonl"),
      ])!
      .accept();
    yield* Effect.promise(() => custody.prune());
    expect(custody.has("c1", "kept", "sig-kept")).toBe(true);
    expect(custody.has("c1", "shrunk", "sig-shrunk")).toBe(false);
    expect(custody.has("c1", "gone", "sig-gone")).toBe(false);
    yield* Effect.promise(() => custody.prune(undefined, "s1"));
    expect(custody.stats()).toEqual({ receipts: 0, reserved: 0, bytes: 0 });
  }),
);

it.effect("retireConsumed removes only the consumed keys of one session", () =>
  Effect.gen(function* () {
    const { custody } = ledger();
    custody.reserve("s1", "c1", [entry("a"), entry("b")])!.accept();
    custody.reserve("s2", "c2", [entry("a")])!.accept();
    yield* Effect.promise(() => custody.retireConsumed("s1", new Set(["a"])));
    expect(custody.has("c1", "a", "sig-a")).toBe(false);
    expect(custody.has("c1", "b", "sig-b")).toBe(true);
    expect(custody.has("c2", "a", "sig-a")).toBe(true);
  }),
);

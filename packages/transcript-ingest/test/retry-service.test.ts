import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import { TranscriptRetry } from "../src/effect";

it.effect("closing the retry service persists the queued operations", () =>
  Effect.gen(function* () {
    const dir = mkdtempSync(join(tmpdir(), "transcript-retry-"));
    const persistPath = join(dir, "retry-queue.json");
    try {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { queue } = yield* TranscriptRetry;
          queue.add("createConversation", { sessionId: "s1" });
        }).pipe(
          Effect.provide(
            TranscriptRetry.layer({
              queue: { persistPath, persistDebounceMs: 60_000 },
              execute: async () => false,
            }),
          ),
        ),
      );
      const persisted = JSON.parse(readFileSync(persistPath, "utf8"));
      expect(JSON.stringify(persisted)).toContain('"sessionId":"s1"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }),
);

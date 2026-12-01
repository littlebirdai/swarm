import { expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import { makeJournalStore } from "../src/journals";
import type { DeliverySteerJournal } from "../src/types";
import { makeMemorySteerJournal } from "./fake-edge";

const scope = { session: "session-1", run: 1 };

const fence = (fenceId: string, turn: string) => ({
  v: 1 as const,
  status: "takeover_fence" as const,
  session: scope.session,
  run: scope.run,
  fencing_token: "lease-1",
  fence_id: fenceId,
  turn,
  baton_token: null,
  new_baton_token: 1,
});

it.effect(
  "T38: pruning keeps the live turn fence and drops both old fences",
  () =>
    Effect.gen(function* () {
      const open = fence("fence-open", "turn-before-restart");
      const closed = {
        ...fence("fence-acked", "turn-before-restart"),
        acknowledged: true as const,
      };
      const live = fence("fence-live", "turn-after-restart");
      const seed: DeliverySteerJournal = {
        fences: [open, closed, live],
        handovers: [],
      };
      const journal = makeMemorySteerJournal(seed);
      const store = makeJournalStore({
        steerJournal: journal,
        runningTurn: () => "turn-after-restart",
      });

      const pruned = yield* store.loadPrunedSteer(scope);

      expect(pruned.fences).toEqual([live]);
      expect(journal.state()?.fences).toEqual([live]);
      expect(store.withoutClosedFences(scope, pruned)).toBe(pruned);
    }),
);

it.effect(
  "T38: with no live turn, pruning keeps only the fence covering a handover",
  () =>
    Effect.gen(function* () {
      const open = fence("fence-open", "turn-before-restart");
      const covered = fence("fence-handover", "turn-being-handed-over");
      const journal = makeMemorySteerJournal({
        fences: [open, covered],
        handovers: [
          {
            ...scope,
            v: 1,
            fencing_token: "lease-1",
            delivery_id: "delivery",
            attempt_id: "attempt",
            seq: 1,
            intent: "steer",
            sender: { kind: "person", id: "sender" },
            expected: { kind: "turn", turn: covered.turn },
            baton_token: covered.baton_token,
          },
        ],
      });
      const store = makeJournalStore({
        steerJournal: journal,
        runningTurn: () => null,
      });

      const first = yield* store.loadPrunedSteer(scope);
      const second = yield* store.loadPrunedSteer(scope);

      expect(first.fences).toEqual([covered]);
      expect(second.fences).toEqual([covered]);
    }),
);

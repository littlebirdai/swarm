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
  "T38 observed: an unacknowledged takeover fence survives pruning after the observed turn moves on, while an acknowledged one from the old turn is dropped",
  () =>
    Effect.gen(function* () {
      const open = fence("fence-open", "turn-before-restart");
      const closed = {
        ...fence("fence-acked", "turn-before-restart"),
        acknowledged: true as const,
      };
      const seed: DeliverySteerJournal = {
        fences: [open, closed],
        handovers: [],
      };
      const journal = makeMemorySteerJournal(seed);
      const store = makeJournalStore({
        steerJournal: journal,
        runningTurn: () => "turn-after-restart",
      });

      const pruned = yield* store.loadPrunedSteer(scope);

      expect(pruned.fences).toEqual([open]);
      expect(journal.state()?.fences).toEqual([open]);
      expect(store.withoutClosedFences(scope, pruned)).toBe(pruned);
    }),
);

it.effect(
  "T38 observed: with no running turn an unacknowledged fence is still kept on every prune",
  () =>
    Effect.gen(function* () {
      const open = fence("fence-open", "turn-before-restart");
      const journal = makeMemorySteerJournal({ fences: [open], handovers: [] });
      const store = makeJournalStore({
        steerJournal: journal,
        runningTurn: () => null,
      });

      const first = yield* store.loadPrunedSteer(scope);
      const second = yield* store.loadPrunedSteer(scope);

      expect(first.fences).toEqual([open]);
      expect(second.fences).toEqual([open]);
    }),
);

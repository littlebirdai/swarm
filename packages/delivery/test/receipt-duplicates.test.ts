import { expect } from "bun:test";
import { SupervisorBus } from "@codecast/edge-supervisor/effect";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Delivery } from "../src/effect";
import { makeJournalStore } from "../src/journals";
import type { DeliveryReceipt, ReceiptJournal } from "../src/types";
import {
  makeFakeServer,
  makeMemoryReceiptJournal,
  makePermit,
  makeTestHarness,
  pause,
  run,
  watchSettled,
  within,
} from "./fake-edge";

const receipt: DeliveryReceipt = {
  delivery_id: "delivery-1",
  provider_item_id: "item-1",
  turn: "turn-1",
};

function strictJournal(): ReceiptJournal & {
  records: Map<string, DeliveryReceipt>;
} {
  const memory = makeMemoryReceiptJournal();
  return {
    ...memory,
    async record(session, next, signal) {
      const previous = await memory.find(session, next.delivery_id, signal);
      if (previous && JSON.stringify(previous) !== JSON.stringify(next))
        throw new Error("receipt conflicts with the recorded receipt");
      await memory.record(session, next, signal);
    },
  };
}

const inDoubt = {
  status: "in_doubt",
  reason: "unknown",
  code: "rpc_timeout",
  message: "Turn start timed out",
} as const;

const receiptMessage = (deliveryId: string, item = `item-${deliveryId}`) =>
  Effect.flatMap(SupervisorBus, (bus) =>
    bus.publish({
      kind: "provider.receipt",
      session: run.session,
      run: run.run,
      delivery_id: deliveryId,
      provider_item_id: item,
      turn: "turn-2",
    }),
  );

it.effect(
  "a conflicting receipt fails and leaves the original on disk and in memory",
  () =>
    Effect.gen(function* () {
      const journal = strictJournal();
      const store = makeJournalStore({ receiptJournal: journal });
      yield* store.saveReceipt("session-1", receipt);
      const conflict = yield* Effect.result(
        store.saveReceipt("session-1", { ...receipt, provider_item_id: "x" }),
      );
      expect(conflict._tag).toBe("Failure");
      expect(yield* store.findReceipt("session-1", "delivery-1")).toEqual(
        receipt,
      );
      expect(journal.records.get("session-1:delivery-1")).toEqual(receipt);
    }),
);

it.effect(
  "two duplicate receipts settle an in-doubt delivery once, and a late duplicate wakes nothing",
  () =>
    Effect.gen(function* () {
      const journal = makeMemoryReceiptJournal();
      const server = makeFakeServer([
        makePermit(),
        makePermit({ delivery_id: "delivery-2", attempt_id: "attempt-2" }),
      ]);
      const harness = makeTestHarness(server, {
        onDeliver: () => Effect.succeed(inDoubt),
      });
      yield* Effect.gen(function* () {
        yield* harness.attach;
        const delivery = yield* Delivery;
        const settled = yield* watchSettled;
        expect(yield* delivery.deliverNext(run)).toMatchObject({
          status: "in_doubt",
          delivery_id: "delivery-1",
        });
        yield* Effect.all(
          [receiptMessage("delivery-1"), receiptMessage("delivery-1")],
          {
            concurrency: "unbounded",
          },
        );
        yield* within(
          settled(run.session, "delivered", "delivery-1"),
          "the receipt settles delivery-1",
        );
        yield* pause(20);
        const applied = () =>
          server.settles.filter(
            (settle) =>
              settle.delivery_id === "delivery-1" &&
              "outcome" in settle &&
              settle.outcome === "applied",
          );
        expect(applied()).toHaveLength(1);

        expect(yield* delivery.deliverNext(run)).toMatchObject({
          status: "in_doubt",
          delivery_id: "delivery-2",
        });
        const settles = server.settles.length;
        const deliveries = harness.deliveries.length;
        yield* receiptMessage("delivery-1", "item-late");
        yield* pause(40);
        expect(server.settles).toHaveLength(settles);
        expect(harness.deliveries).toHaveLength(deliveries);
        expect(journal.records.has(`${run.session}:delivery-1`)).toBe(false);
        expect(server.head()?.permit.delivery_id).toBe("delivery-2");
      }).pipe(
        Effect.provide(
          Layer.provideMerge(
            Delivery.layer({ receiptJournal: journal }),
            SupervisorBus.layer,
          ),
        ),
      );
    }),
);

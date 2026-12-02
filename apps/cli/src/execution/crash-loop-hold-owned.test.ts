import { expect, test } from "bun:test";
import type { ClaimGrant } from "@codecast/edge-client";
import type { OwnedSession } from "@codecast/provider-contract";
import { until } from "../../../../tests/codex-driver-parity/peers.js";
import { strictStub } from "../test-helpers/strictStub.js";
import { bindingFor, fixture } from "./codex-owned-pilot-fixture.js";
import { CodexPilotDelivery } from "./codex-pilot-delivery.js";
import { InMemoryExecutionOperationJournal } from "./local-journal.js";

const claim: ClaimGrant = {
  v: 1,
  status: "granted",
  session: "pilot",
  run: 1,
  fencing_token: "edge-lease",
  lease_ms: 60_000,
  last_pane_instance: 0,
};

test("an owned turn that is delivered clears the local start failure streak", async () => {
  const f = fixture("receipt");
  const binding = bindingFor(f.pilotRequest, true);
  const journal = new InMemoryExecutionOperationJournal().deliveryReceipts;
  const delivery = new CodexPilotDelivery(
    (op, body, abort) =>
      fetch(`https://pilot.invalid/edge/v1/${op}`, {
        method: "POST",
        body: JSON.stringify(body),
        signal: abort,
      }),
    (message) => f.logs.push(message),
  );
  delivery.receiptJournal = journal;
  const signal = new AbortController().signal;
  const session = strictStub<OwnedSession>("owned provider", {
    getCheckpoint: () => f.deliveryThread,
    async steer(request) {
      await journal.record(
        "pilot",
        f.deliveryThread,
        {
          delivery_id: request.delivery_id,
          provider_item_id: "provider-item-1",
          turn: "turn-1",
        },
        signal,
      );
      return {
        status: "duplicate",
        receipt: { delivery_id: request.delivery_id },
      };
    },
  });
  const coordinator = f.runtime.coordinator;
  try {
    for (let i = 0; i < 5; i++)
      coordinator.recordStartFailure("pilot", "agent exited");
    expect(coordinator.startHold("pilot")?.failures).toHaveLength(5);
    f.enqueue(1);
    await delivery.drain(
      binding,
      coordinator,
      session,
      claim,
      async (text) => text,
      signal,
      true,
    );
    await until(() => f.settlements.length === 1, "the delivery settles");
    expect(coordinator.startHold("pilot")).toBeUndefined();
  } finally {
    await delivery.clearImages();
    await f.dispose();
  }
});

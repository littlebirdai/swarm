import { expect, test } from "bun:test";
import { until } from "../../../../tests/codex-driver-parity/peers.js";
import { fixture, item } from "./codex-owned-pilot-fixture.js";

test("acknowledges a takeover fence via takeover.ack and keeps draining without failing the pilot", async () => {
  const f = fixture("receipt-before-reply");
  try {
    f.initial([item(f.pilotRequest)]);
    await f.runtime.start();
    const { onUpdate } = f.workSubscription();

    f.enqueue(1);
    const first = f.runtime.processWorkUpdate([
      {
        ...item(f.pilotRequest, f.ready(f.pilotRequest)),
        nextDeliverySequence: 1,
      },
    ]);
    await until(
      () => f.deliveryRequests().length === 1,
      "Codex receives initial turn",
    );
    const call = f.deliveryRequests()[0]!;
    await f.sendFrame({
      frame: {
        method: "turn/started",
        params: {
          threadId: f.deliveryThread,
          turn: { id: "actual-turn-1", status: "inProgress" },
        },
      },
    });
    await f.sendFrame({
      frame: {
        method: "item/completed",
        params: {
          threadId: f.deliveryThread,
          turnId: "actual-turn-1",
          item: {
            type: "userMessage",
            id: "provider-item-1",
            clientId: call.params?.clientUserMessageId,
            content: call.params?.input,
          },
        },
      },
    });
    await f.sendFrame({ ackStart: true });
    await first;

    f.setPermitReadStatus("takeover_fence");
    onUpdate([
      {
        ...item(f.pilotRequest, f.ready(f.pilotRequest)),
        nextDeliverySequence: 2,
      },
    ]);
    await f.runtime.processWorkUpdate([]);

    expect(f.actions).toContain("edge:takeover.ack");
    expect(f.logs.join("\n")).not.toContain(
      "cannot acknowledge a takeover fence",
    );
    expect(f.pilot!.ownsThread(f.deliveryThread)).toBe(true);
  } finally {
    await f.dispose();
  }
});

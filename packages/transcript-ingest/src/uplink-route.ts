import {
  sharedBusLayer,
  type SupervisorBusHandle,
} from "@codecast/edge-supervisor/effect";
import { makeFacade } from "@codecast/effect-kit/effect";
import * as Layer from "effect/Layer";
import type {
  TranscriptUplinkClientLike,
  TranscriptUplinkRoute,
} from "./types";
import { TranscriptUplinkBridge } from "./uplink-bridge";

const routedBuses = new WeakSet<SupervisorBusHandle>();

export async function openTranscriptUplinkRoute(
  bus: SupervisorBusHandle,
  opening: Promise<TranscriptUplinkClientLike>,
): Promise<TranscriptUplinkRoute> {
  if (routedBuses.has(bus))
    throw new Error("The supervisor bus already has a transcript uplink route");
  routedBuses.add(bus);
  const facade = makeFacade(
    TranscriptUplinkBridge.layer.pipe(Layer.provide(sharedBusLayer(bus))),
  );
  let bridge: TranscriptUplinkBridge["Service"];
  try {
    bridge = await facade.run(TranscriptUplinkBridge);
  } catch (error) {
    routedBuses.delete(bus);
    await facade.dispose();
    throw error;
  }
  void opening.then(
    (client) => facade.run(bridge.attach(client)),
    (error: unknown) => facade.run(bridge.fail(error)),
  );
  return {
    submit: (write) => facade.run(bridge.submit(write)),
    waitForReplay: (conversationId) =>
      facade.run(bridge.waitForReplay(conversationId)),
    close: async () => {
      await facade.dispose();
      routedBuses.delete(bus);
    },
  };
}

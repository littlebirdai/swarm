import type { SupervisorBus } from "@codecast/edge-supervisor/effect";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { deliveryBridgeLayer } from "./bridge";
import { Delivery } from "./effect";
import { issuingBusLayer, makeIssuedRequests } from "./issued-requests";
import type { DeliveryServiceOptions } from "./types";

export function deliveryServiceLayer(
  options: DeliveryServiceOptions,
  bus: Layer.Layer<SupervisorBus>,
) {
  const { bridge, bridgeLimits, ...deliveryOptions } = options;
  return Layer.unwrap(
    Effect.sync(() => {
      const issued = makeIssuedRequests();
      return Delivery.layer(deliveryOptions).pipe(
        Layer.provide(issuingBusLayer(issued)),
        Layer.provideMerge(
          deliveryBridgeLayer(
            deliveryOptions.session,
            issued,
            bridge,
            bridgeLimits,
          ),
        ),
        Layer.provideMerge(bus),
      );
    }),
  );
}

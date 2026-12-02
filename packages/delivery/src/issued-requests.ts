import {
  SupervisorBus,
  type BusMessage,
} from "@codecast/edge-supervisor/effect";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const MAX_ISSUED_REQUESTS = 4096;

export type IssuedRequests = {
  issue(message: BusMessage): void;
  take(message: BusMessage): boolean;
};

export function makeIssuedRequests(): IssuedRequests {
  const issued = new Set<string>();
  return {
    issue: (message) => {
      if (!("request_id" in message)) return;
      if (issued.size >= MAX_ISSUED_REQUESTS) {
        const oldest = issued.values().next().value;
        if (oldest !== undefined) issued.delete(oldest);
      }
      issued.add(message.request_id);
    },
    take: (message) =>
      "request_id" in message && issued.delete(message.request_id),
  };
}

export function issuingBusLayer(issued: IssuedRequests) {
  return Layer.effect(
    SupervisorBus,
    Effect.map(SupervisorBus, (shared) =>
      SupervisorBus.of({
        ...shared,
        publish: (message) =>
          Effect.suspend(() => {
            issued.issue(message);
            return shared.publish(message);
          }),
        request: (message, responseKind, match, timeoutMs) =>
          Effect.suspend(() => {
            issued.issue(message);
            return shared.request(message, responseKind, match, timeoutMs);
          }),
      }),
    ),
  );
}

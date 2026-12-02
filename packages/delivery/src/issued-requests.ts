import {
  SupervisorBus,
  type BusMessage,
} from "@codecast/edge-supervisor/effect";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const MAX_ISSUED_REQUESTS = 4096;

function trackedRequestId(message: BusMessage): string | undefined {
  if (message.kind === "provider.deliver.cancel" || !("request_id" in message))
    return undefined;
  return message.request_id;
}

export type IssuedRequests = {
  issue(message: BusMessage): void;
  take(message: BusMessage): boolean;
  release(message: BusMessage): void;
  clear(): void;
  size(): number;
};

export function makeIssuedRequests(): IssuedRequests {
  const issued = new Set<string>();
  return {
    issue: (message) => {
      const id = trackedRequestId(message);
      if (id === undefined) return;
      if (issued.size >= MAX_ISSUED_REQUESTS) {
        const oldest = issued.values().next().value;
        if (oldest !== undefined) issued.delete(oldest);
      }
      issued.add(id);
    },
    take: (message) => {
      const id = trackedRequestId(message);
      return id !== undefined && issued.delete(id);
    },
    release: (message) => {
      const id = trackedRequestId(message);
      if (id !== undefined) issued.delete(id);
    },
    clear: () => {
      issued.clear();
    },
    size: () => issued.size,
  };
}

export function issuingBusLayer(issued: IssuedRequests) {
  return Layer.effect(
    SupervisorBus,
    Effect.gen(function* () {
      const shared = yield* SupervisorBus;
      yield* Effect.addFinalizer(() => Effect.sync(() => issued.clear()));
      return SupervisorBus.of({
        ...shared,
        publish: (message) =>
          Effect.suspend(() => {
            issued.issue(message);
            return shared.publish(message);
          }).pipe(
            Effect.onError(() => Effect.sync(() => issued.release(message))),
          ),
        request: (message, responseKind, match, timeoutMs) =>
          Effect.suspend(() => {
            issued.issue(message);
            return shared.request(message, responseKind, match, timeoutMs);
          }).pipe(Effect.ensuring(Effect.sync(() => issued.release(message)))),
      });
    }),
  );
}

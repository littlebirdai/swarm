import { describe, expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import {
  BusUnavailableError,
  BusValidationError,
  SupervisorBus,
  type BusMessageOf,
} from "@codecast/edge-supervisor/effect";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { issuingBusLayer, makeIssuedRequests } from "../src/issued-requests";

const cancelMessage: BusMessageOf<"provider.deliver.cancel"> = {
  kind: "provider.deliver.cancel",
  request_id: "req-cancel",
};

const recoverMessage = (
  requestId: string,
): BusMessageOf<"provider.recover"> => ({
  kind: "provider.recover",
  request_id: requestId,
  session: "session-1",
  run: 1,
  fencing_token: "fence-1",
  delivery_id: "del-1",
  attempt_id: "attempt-1",
});

describe("issued-requests", () => {
  it.effect(
    "ignores provider.deliver.cancel and cleans up on publish errors",
    () =>
      Effect.gen(function* () {
        const issued = makeIssuedRequests();
        const validation = new BusValidationError({
          kind: "provider.recover",
          cause: "invalid",
        });
        const unavailable = new BusUnavailableError({
          kind: "provider.recover",
          reason: "closed",
        });
        const failingBus = Layer.effect(
          SupervisorBus,
          Effect.map(SupervisorBus, (base) =>
            SupervisorBus.of({
              ...base,
              publish: () => Effect.fail(validation),
              request: () => Effect.fail(unavailable),
            }),
          ),
        ).pipe(Layer.provide(SupervisorBus.layer));

        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const context = yield* Layer.buildWithScope(
          issuingBusLayer(issued).pipe(Layer.provide(failingBus)),
          scope,
        );
        const bus = yield* Effect.provide(SupervisorBus, context);

        issued.issue(cancelMessage);
        expect(issued.size()).toBe(0);

        const failed = yield* Effect.result(
          bus.publish(recoverMessage("req-fail")),
        );
        expect(failed._tag).toBe("Failure");
        expect(issued.size()).toBe(0);
      }),
  );

  it.effect(
    "releases request ids on timeout, interruption, and scope disposal",
    () =>
      Effect.gen(function* () {
        const issued = makeIssuedRequests();
        const scope = yield* Scope.make();
        const context = yield* Layer.buildWithScope(
          issuingBusLayer(issued).pipe(Layer.provide(SupervisorBus.layer)),
          scope,
        );
        const bus = yield* Effect.provide(SupervisorBus, context);

        const timeoutMsg = recoverMessage("req-timeout");
        const timedOut = yield* Effect.forkChild(
          Effect.result(
            bus.request(
              timeoutMsg,
              "provider.recover.result",
              (r) => r.request_id === timeoutMsg.request_id,
              50,
            ),
          ),
          { startImmediately: true },
        );
        yield* TestClock.adjust("50 millis");
        expect((yield* Fiber.join(timedOut))._tag).toBe("Failure");
        expect(issued.size()).toBe(0);
        expect(issued.take(timeoutMsg)).toBe(false);

        const interrupted = yield* Effect.forkChild(
          bus.request(
            recoverMessage("req-interrupt"),
            "provider.recover.result",
            (r) => r.request_id === "req-interrupt",
            1_000,
          ),
          { startImmediately: true },
        );
        yield* Fiber.interrupt(interrupted);
        expect(issued.size()).toBe(0);

        yield* bus.publish(recoverMessage("req-live"));
        expect(issued.size()).toBe(1);
        yield* Scope.close(scope, Exit.void);
        expect(issued.size()).toBe(0);
      }),
  );
});

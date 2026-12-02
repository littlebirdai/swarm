import type { PermitsNextRequest } from "@codecast/edge-contract";
import { expect } from "bun:test";
import {
  SupervisorBus,
  type ProviderDeliverOutcome,
} from "@codecast/edge-supervisor/effect";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { adjust } from "effect/testing/TestClock";
import { Delivery } from "../src/effect";
import { deliveryServiceLayer } from "../src/service-layer";
import {
  fakeServerBridge,
  makeFakeServer,
  makeMemoryReceiptJournal,
  makePermit,
  makeTestHarness,
  pause,
  run,
  runFor,
  watchSettled,
  within,
} from "./fake-edge";

const receiptFor = (deliveryId: string) => ({
  delivery_id: deliveryId,
  provider_item_id: `item-${deliveryId}`,
  turn: "turn-1",
});

const deliveredFor = (deliveryId: string): ProviderDeliverOutcome => ({
  status: "delivered",
  receipt: receiptFor(deliveryId),
});

const wake = (session: string) =>
  Effect.flatMap(SupervisorBus, (bus) =>
    bus.publish({
      kind: "delivery.wake",
      session,
      run: 1,
      fencing_token: "lease-1",
    }),
  );

it.effect(
  "a session lock in use is never dropped while other sessions come and go",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const server = makeFakeServer([makePermit()]);
      const harness = makeTestHarness(server, {
        onDeliver: (req) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(release);
            return deliveredFor(req.delivery_id);
          }),
      });

      yield* Effect.gen(function* () {
        yield* harness.attach;
        const delivery = yield* Delivery;
        const first = yield* Effect.forkChild(delivery.deliverNext(run), {
          startImmediately: true,
        });
        yield* within(Deferred.await(entered), "the first delivery");
        for (let index = 0; index < 1_100; index++) {
          yield* delivery.deliverNext(runFor(`other-${index}`));
        }
        const second = yield* Effect.forkChild(delivery.deliverNext(run), {
          startImmediately: true,
        });
        yield* pause(20);
        expect(server.permitReads()).toBe(1);

        yield* Deferred.succeed(release, undefined);
        expect(yield* within(Fiber.join(first), "the first delivery")).toEqual(
          expect.objectContaining({ status: "delivered" }),
        );
        expect(yield* within(Fiber.join(second), "the second step")).toEqual({
          status: "empty",
        });
        expect(server.permitReads()).toBe(2);
      }).pipe(
        Effect.ensuring(Deferred.succeed(release, undefined)),
        Effect.provide(
          Layer.provideMerge(Delivery.layer(), SupervisorBus.layer),
        ),
      );
    }),
);

it.effect(
  "a wake for a session inside its uninterruptible step does not stall other sessions",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const server = makeFakeServer([
        makePermit(),
        makePermit({ session: "session-2" }),
      ]);
      const harness = makeTestHarness(server, {
        onDeliver: (req) =>
          req.session === "session-1"
            ? Effect.gen(function* () {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
                return deliveredFor(req.delivery_id);
              })
            : Effect.succeed(deliveredFor(req.delivery_id)),
      });

      yield* Effect.gen(function* () {
        yield* harness.attach;
        yield* Delivery;
        const settled = yield* watchSettled;
        yield* wake("session-1");
        yield* within(Deferred.await(entered), "session-1 to deliver");
        yield* wake("session-1");
        yield* Effect.yieldNow;
        yield* wake("session-2");
        yield* within(
          settled("session-2", "delivered"),
          "session-2 to settle while session-1 is busy",
        );
        expect(server.head("session-1")?.state).toBe("delivery-started");

        yield* Deferred.succeed(release, undefined);
        yield* within(settled("session-1", "delivered"), "session-1 to settle");
        expect(harness.deliveries).toHaveLength(2);
        expect(
          server.settles.map(({ session, outcome }) => [session, outcome]),
        ).toEqual([
          ["session-2", "applied"],
          ["session-1", "applied"],
        ]);
      }).pipe(
        Effect.ensuring(Deferred.succeed(release, undefined)),
        Effect.provide(
          Layer.provideMerge(Delivery.layer(), SupervisorBus.layer),
        ),
      );
    }),
);

it.effect(
  "closing the service layer keeps the bridge until the running step settles",
  () =>
    Effect.gen(function* () {
      const server = makeFakeServer([makePermit()]);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const layerScope = yield* Scope.make();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => release.resolve()).pipe(
          Effect.andThen(Scope.close(layerScope, Exit.void)),
        ),
      );
      const context = yield* Layer.buildWithScope(
        deliveryServiceLayer(
          {
            session: "session-1",
            bridge: fakeServerBridge(server, async (request) => {
              entered.resolve();
              await release.promise;
              return deliveredFor(request.delivery_id);
            }),
          },
          SupervisorBus.layer,
        ),
        layerScope,
      );
      yield* wake("session-1").pipe(Effect.provide(context));
      yield* within(
        Effect.promise(() => entered.promise),
        "the bridge to deliver",
      );

      const closing = yield* Effect.forkChild(
        Scope.close(layerScope, Exit.void),
        { startImmediately: true },
      );
      yield* Effect.yieldNow;
      release.resolve();
      yield* within(Fiber.await(closing), "the layer to close");
      expect(server.settles).toMatchObject([
        { delivery_id: "delivery-1", outcome: "applied" },
      ]);
      expect(server.head()).toBeUndefined();
    }),
);

it.effect("a bus timeout on an edge call is retried inside the drain", () =>
  Effect.gen(function* () {
    let dropped = 0;
    const server = makeFakeServer([makePermit()]);
    const harness = makeTestHarness(server, {
      dropReply: (message) =>
        message.kind === "edge.permits.next" && dropped++ === 0,
    });

    yield* Effect.gen(function* () {
      yield* harness.attach;
      const delivery = yield* Delivery;
      const drained = yield* Effect.forkChild(delivery.drain(run), {
        startImmediately: true,
      });
      yield* adjust(30_000);
      yield* adjust(1_000);
      const exit = yield* within(Fiber.await(drained), "the drain");
      expect(exit).toEqual(Exit.succeed({ status: "empty" }));
      expect(harness.calls[0]).toBe("dropped:edge.permits.next");
      expect(server.settles).toMatchObject([{ outcome: "applied" }]);
    }).pipe(
      Effect.provide(
        Layer.provideMerge(
          Delivery.layer({ baseRetryMs: 100 }),
          SupervisorBus.layer,
        ),
      ),
    );
  }),
);

it.effect(
  "a provider call that outlives its request is cancelled, and its late result settles the delivery",
  () =>
    Effect.gen(function* () {
      const answer = yield* Deferred.make<void>();
      const journal = makeMemoryReceiptJournal();
      const server = makeFakeServer([
        makePermit(),
        makePermit({ delivery_id: "delivery-2", attempt_id: "attempt-2" }),
      ]);
      const harness = makeTestHarness(server, {
        onDeliver: (req) =>
          Deferred.await(answer).pipe(Effect.as(deliveredFor(req.delivery_id))),
      });

      yield* Effect.gen(function* () {
        yield* harness.attach;
        const delivery = yield* Delivery;
        const settled = yield* watchSettled;
        const step = yield* Effect.forkChild(delivery.deliverNext(run), {
          startImmediately: true,
        });
        yield* within(
          Effect.repeat(Effect.yieldNow, {
            until: () => harness.deliveries.length === 1,
          }),
          "the provider call",
        );
        yield* adjust(30_000);
        expect(yield* within(Fiber.join(step), "the timed out step")).toEqual(
          expect.objectContaining({
            status: "in_doubt",
            code: "provider_timeout",
          }),
        );
        expect(server.head()?.state).toBe("ambiguous");
        expect(
          harness.calls.some((call) =>
            call.startsWith("provider.deliver.cancel:"),
          ),
        ).toBe(true);

        yield* Deferred.succeed(answer, undefined);
        yield* within(
          settled("session-1", "delivered", "delivery-1"),
          "the late result to settle delivery-1",
        );
        expect(server.settles).toMatchObject([
          { delivery_id: "delivery-1", outcome: "in_doubt" },
          {
            delivery_id: "delivery-1",
            outcome: "applied",
            resolution_evidence: JSON.stringify(receiptFor("delivery-1")),
          },
        ]);
        expect(harness.deliveries).toHaveLength(1);
        expect(journal.records.size).toBe(0);
      }).pipe(
        Effect.ensuring(Deferred.succeed(answer, undefined)),
        Effect.provide(
          Layer.provideMerge(
            Delivery.layer({ receiptJournal: journal }),
            SupervisorBus.layer,
          ),
        ),
      );
    }),
);

for (const order of [
  "answer before the limit",
  "answer first",
  "timeout first",
] as const) {
  it.effect(
    `a provider result near its time limit still settles the delivery (${order})`,
    () =>
      Effect.gen(function* () {
        const answer = yield* Deferred.make<void>();
        const server = makeFakeServer([makePermit()]);
        const harness = makeTestHarness(server, {
          onDeliver: (req) =>
            (order === "timeout first"
              ? Effect.sleep(1_000)
              : Deferred.await(answer)
            ).pipe(Effect.as(deliveredFor(req.delivery_id))),
        });

        yield* Effect.gen(function* () {
          yield* harness.attach;
          const delivery = yield* Delivery;
          const settled = yield* watchSettled;
          yield* Effect.forkChild(
            Effect.sleep(
              order === "answer before the limit" ? 999 : 1_000,
            ).pipe(Effect.andThen(Deferred.succeed(answer, undefined))),
            { startImmediately: true },
          );
          const step = yield* Effect.forkChild(delivery.deliverNext(run), {
            startImmediately: true,
          });
          yield* within(
            Effect.repeat(Effect.yieldNow, {
              until: () => harness.deliveries.length === 1,
            }),
            "the provider call",
          );
          if (order === "answer before the limit") {
            yield* adjust(999);
            yield* pause(20);
            yield* adjust(1);
          } else {
            yield* adjust(1_000);
          }
          yield* within(Fiber.await(step), "the delivery step");
          yield* within(
            settled("session-1", "delivered", "delivery-1"),
            "delivery-1 to settle as delivered",
          );
          expect(server.head()).toBeUndefined();
          expect(
            server.settles.filter(({ outcome }) => outcome === "applied"),
          ).toHaveLength(1);
          if (order === "answer before the limit") {
            expect(server.settles.map(({ outcome }) => outcome)).toEqual([
              "applied",
            ]);
          }
        }).pipe(
          Effect.provide(
            Layer.provideMerge(
              Delivery.layer({ providerTimeoutMs: 1_000 }),
              SupervisorBus.layer,
            ),
          ),
        );
      }),
  );
}

it.effect(
  "a wake over the drain limit waits for a free drain instead of being dropped",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const server = makeFakeServer([
        makePermit(),
        makePermit({ session: "session-2" }),
      ]);
      const harness = makeTestHarness(server, {
        onDeliver: (req) =>
          req.session === "session-1"
            ? Effect.gen(function* () {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
                return deliveredFor(req.delivery_id);
              })
            : Effect.succeed(deliveredFor(req.delivery_id)),
      });

      yield* Effect.gen(function* () {
        yield* harness.attach;
        yield* Delivery;
        const settled = yield* watchSettled;
        yield* wake("session-1");
        yield* within(Deferred.await(entered), "session-1 to deliver");
        yield* wake("session-2");
        yield* pause(20);
        expect(server.permitReads("session-2")).toBe(0);

        yield* Deferred.succeed(release, undefined);
        yield* within(settled("session-1", "delivered"), "session-1 to settle");
        yield* within(
          settled("session-2", "delivered"),
          "the queued wake for session-2 to run",
        );
        expect(harness.deliveries).toHaveLength(2);
      }).pipe(
        Effect.ensuring(Deferred.succeed(release, undefined)),
        Effect.provide(
          Layer.provideMerge(
            Delivery.layer({ maxActiveDrains: 1 }),
            SupervisorBus.layer,
          ),
        ),
      );
    }),
);

it.effect(
  "a busy provider slot neither blocks edge calls nor settles a recovery in doubt",
  () =>
    Effect.gen(function* () {
      const server = makeFakeServer([makePermit()]);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const layerScope = yield* Scope.make();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => release.resolve()).pipe(
          Effect.andThen(Scope.close(layerScope, Exit.void)),
        ),
      );
      const context = yield* Layer.buildWithScope(
        deliveryServiceLayer(
          {
            session: "session-1",
            providerTimeoutMs: 1_000,
            bridgeLimits: {
              edge: { maxConcurrent: 4 },
              provider: { maxConcurrent: 1 },
            },
            bridge: fakeServerBridge(
              server,
              async (request) => {
                entered.resolve();
                await release.promise;
                return deliveredFor(request.delivery_id);
              },
              async () => ({
                status: "in_doubt",
                code: "unknown",
                message: "still uncertain",
              }),
            ),
          },
          SupervisorBus.layer,
        ),
        layerScope,
      );
      yield* Effect.gen(function* () {
        const delivery = yield* Delivery;
        const first = yield* Effect.forkChild(delivery.deliverNext(run), {
          startImmediately: true,
        });
        yield* within(
          Effect.promise(() => entered.promise),
          "the provider slot to fill",
        );
        yield* Effect.yieldNow;
        yield* adjust(1_000);
        const timedOut = yield* within(Fiber.join(first), "the first step");
        expect(timedOut).toMatchObject({ status: "in_doubt" });
        const settled = server.settles.length;

        const busy = yield* within(
          delivery.deliverNext(run),
          "the recovery step",
        );
        expect(busy).toMatchObject({
          status: "retry_scheduled",
          code: "delivery_bridge_busy",
        });
        expect(server.settles).toHaveLength(settled);
        expect(server.head()?.state).toBe("ambiguous");
      }).pipe(Effect.provide(context));
    }),
);

it.effect(
  "delivery services share one bus and each bridge answers only its own engine",
  () =>
    Effect.gen(function* () {
      const server = makeFakeServer([
        makePermit(),
        makePermit({ session: "session-2" }),
      ]);
      const seen = new Map<string, string[]>();
      const record = (owner: string, session: string) =>
        seen.set(owner, [...(seen.get(owner) ?? []), session]);
      const bridgeFor = (owner: string) => {
        const base = fakeServerBridge(server, async (request) => {
          record(owner, request.session);
          return deliveredFor(request.delivery_id);
        });
        return {
          ...base,
          permitsNext: async (
            request: PermitsNextRequest,
            signal: AbortSignal,
          ) => {
            record(owner, request.session);
            return base.permitsNext!(request, signal);
          },
        };
      };
      const busScope = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(busScope, Exit.void));
      const busContext = yield* Layer.buildWithScope(
        SupervisorBus.layer,
        busScope,
      );
      const shared = Layer.succeedContext(busContext);
      const serviceFor = (session: string, owner = session) =>
        Layer.buildWithScope(
          deliveryServiceLayer({ session, bridge: bridgeFor(owner) }, shared),
          busScope,
        );
      yield* serviceFor("session-1", "idle-session-1");
      const first = yield* serviceFor("session-1");
      const second = yield* serviceFor("session-2");
      const deliver = (context: typeof first, request: PermitsNextRequest) =>
        Effect.flatMap(Delivery, (delivery) =>
          delivery.deliverNext(request),
        ).pipe(Effect.provide(context));

      expect(yield* within(deliver(first, run), "session-1")).toMatchObject({
        status: "delivered",
      });
      expect(
        yield* within(deliver(second, runFor("session-2")), "session-2"),
      ).toMatchObject({ status: "delivered" });
      const crossed = yield* Effect.result(deliver(first, runFor("session-2")));
      expect(crossed).toMatchObject({
        _tag: "Failure",
        failure: { code: "delivery_session_mismatch" },
      });
      expect(seen.get("session-1")).toEqual(["session-1", "session-1"]);
      expect(seen.get("session-2")).toEqual(["session-2", "session-2"]);
      expect(seen.get("idle-session-1")).toBeUndefined();
      expect(server.settles.map(({ session }) => session)).toEqual([
        "session-1",
        "session-2",
      ]);
    }),
);

for (const timing of ["before", "after"] as const) {
  it.effect(
    `a provider result for another attempt is ignored ${timing} the time limit`,
    () =>
      Effect.gen(function* () {
        const server = makeFakeServer([makePermit()]);
        const harness = makeTestHarness(server, {
          onDeliver: (req) =>
            (timing === "before" ? Effect.void : Effect.sleep(2_000)).pipe(
              Effect.as(deliveredFor(req.delivery_id)),
            ),
          replyAttemptId: () => "attempt-other",
        });

        yield* Effect.gen(function* () {
          yield* harness.attach;
          const delivery = yield* Delivery;
          const step = yield* Effect.forkChild(delivery.deliverNext(run), {
            startImmediately: true,
          });
          yield* within(
            Effect.repeat(Effect.yieldNow, {
              until: () => harness.deliveries.length === 1,
            }),
            "the provider call",
          );
          yield* pause(10);
          yield* adjust(1_000);
          expect(yield* within(Fiber.join(step), "the step")).toMatchObject({
            status: "in_doubt",
            code: "provider_timeout",
          });
          yield* adjust(1_000);
          yield* pause(20);
          expect(server.settles.map(({ outcome }) => outcome)).toEqual([
            "in_doubt",
          ]);
          expect(server.head()?.state).toBe("ambiguous");
        }).pipe(
          Effect.provide(
            Layer.provideMerge(
              Delivery.layer({ providerTimeoutMs: 1_000 }),
              SupervisorBus.layer,
            ),
          ),
        );
      }),
  );
}

it.effect(
  "a second wake for a queued session keeps its place and its send",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const server = makeFakeServer([
        makePermit(),
        makePermit({ session: "session-2" }),
        makePermit({ session: "session-3" }),
      ]);
      const harness = makeTestHarness(server, {
        onDeliver: (req) =>
          req.session === "session-1"
            ? Effect.gen(function* () {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
                return deliveredFor(req.delivery_id);
              })
            : Effect.succeed(deliveredFor(req.delivery_id)),
      });

      yield* Effect.gen(function* () {
        yield* harness.attach;
        const bus = yield* SupervisorBus;
        yield* Delivery;
        const settled = yield* watchSettled;
        yield* wake("session-1");
        yield* within(Deferred.await(entered), "session-1 to deliver");
        yield* wake("session-2");
        yield* wake("session-3");
        yield* bus.publish({
          kind: "delivery.wake",
          session: "session-2",
          run: 1,
          fencing_token: "lease-1",
          send_new: false,
        });
        yield* Deferred.succeed(release, undefined);
        yield* within(settled("session-3", "delivered"), "session-3 to settle");
        yield* within(settled("session-2", "delivered"), "session-2 to settle");
        expect(server.settles.map(({ session }) => session)).toEqual([
          "session-1",
          "session-2",
          "session-3",
        ]);
      }).pipe(
        Effect.ensuring(Deferred.succeed(release, undefined)),
        Effect.provide(
          Layer.provideMerge(
            Delivery.layer({ maxActiveDrains: 1 }),
            SupervisorBus.layer,
          ),
        ),
      );
    }),
);

it.effect(
  "a receipt wake refused at the wake cap runs when a drain slot frees",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const server = makeFakeServer([
        makePermit(),
        makePermit({ session: "session-busy" }),
      ]);
      const harness = makeTestHarness(server, {
        onDeliver: (req) =>
          req.session === "session-1"
            ? Effect.succeed({
                status: "in_doubt",
                reason: "unknown",
                code: "rpc_timeout",
                message: "Turn start timed out",
              })
            : Effect.gen(function* () {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
                return deliveredFor(req.delivery_id);
              }),
      });

      yield* Effect.gen(function* () {
        yield* harness.attach;
        const bus = yield* SupervisorBus;
        const delivery = yield* Delivery;
        expect(yield* delivery.deliverNext(run)).toMatchObject({
          status: "in_doubt",
        });
        yield* wake("session-busy");
        yield* within(Deferred.await(entered), "the busy session to deliver");
        for (let index = 0; index < 1_024; index++) {
          yield* wake(`queued-${index}`);
        }
        yield* bus.publish({
          kind: "provider.receipt",
          session: "session-1",
          run: 1,
          delivery_id: "delivery-1",
          provider_item_id: "item-late",
          turn: "turn-2",
        });
        yield* pause(20);
        expect(server.head()?.state).toBe("ambiguous");

        yield* Deferred.succeed(release, undefined);
        yield* within(
          Effect.repeat(Effect.sleep(5), { until: () => !server.head() }),
          "the refused receipt wake to settle delivery-1",
          5_000,
        );
        expect(
          server.settles
            .filter(({ session }) => session === "session-1")
            .map(({ outcome }) => outcome),
        ).toEqual(["in_doubt", "applied"]);
      }).pipe(
        Effect.ensuring(Deferred.succeed(release, undefined)),
        Effect.provide(
          Layer.provideMerge(
            Delivery.layer({ maxActiveDrains: 1 }),
            SupervisorBus.layer,
          ),
        ),
      );
    }),
);

it.effect(
  "more than 1,024 provider calls in flight all keep their results",
  () =>
    Effect.gen(function* () {
      const calls = 1_025;
      const release = yield* Deferred.make<void>();
      const sessions = Array.from(
        { length: calls },
        (_, index) => `many-${index}`,
      );
      const server = makeFakeServer(
        sessions.map((session) => makePermit({ session })),
      );
      const harness = makeTestHarness(server, {
        onDeliver: (req) =>
          Deferred.await(release).pipe(
            Effect.as(deliveredFor(req.delivery_id)),
          ),
      });

      yield* Effect.gen(function* () {
        yield* harness.attach;
        const delivery = yield* Delivery;
        const steps = [];
        for (const session of sessions) {
          steps.push(
            yield* Effect.forkChild(delivery.deliverNext(runFor(session)), {
              startImmediately: true,
            }),
          );
          yield* Effect.repeat(Effect.yieldNow, {
            until: () => harness.deliveries.length === steps.length,
          });
        }
        yield* Deferred.succeed(release, undefined);
        yield* within(
          Effect.forEach(steps, (step) => Fiber.join(step)),
          "every step to finish",
          10_000,
        );
        expect(
          sessions.filter((session) => server.head(session) !== undefined),
        ).toEqual([]);
      }).pipe(
        Effect.ensuring(Deferred.succeed(release, undefined)),
        Effect.provide(
          Layer.provideMerge(Delivery.layer(), SupervisorBus.layer),
        ),
      );
    }),
  20_000,
);

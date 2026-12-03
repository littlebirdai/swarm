import { expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { Relay } from "../src/index";
import { claims, FakeSocket, harness, peer } from "./fixtures";

const many = 2_500;
const scale = {
  maxPreAuthConnections: many + 1,
  maxConnections: many + 1,
  maxConnectionsPerSubject: many + 1,
};

class OrderedSocket extends FakeSocket {
  constructor(
    readonly id: number,
    log: number[],
  ) {
    super();
    const close = this.close;
    this.close = (code: number) => {
      log.push(this.id);
      close(code);
    };
  }
}

it.effect(
  "expires thousands of unauthenticated sockets at their handshake deadline in open order",
  () =>
    harness(
      Effect.gen(function* () {
        yield* TestClock.setTime(1000);
        const relay = yield* Relay;
        const closed: number[] = [];
        const sockets: OrderedSocket[] = [];
        for (let id = 0; id < many; id++) {
          const socket = new OrderedSocket(id, closed);
          sockets.push(socket);
          yield* relay.open(socket);
          if (id % 500 === 499) yield* TestClock.adjust(1);
        }
        yield* TestClock.adjust(494);
        expect(closed).toEqual([]);
        yield* TestClock.adjust(1);
        expect(closed).toEqual(Array.from({ length: 500 }, (_, id) => id));
        yield* TestClock.adjust(4);
        expect(closed).toEqual(Array.from({ length: many }, (_, id) => id));
        for (const socket of sockets)
          expect(socket.events).toEqual([
            { type: "hello", status: "unauthorized" },
            { type: "closed", code: 1008 },
          ]);
      }),
      scale,
    ),
);

it.effect("a closed socket leaves the deadline schedule", () =>
  harness(
    Effect.gen(function* () {
      yield* TestClock.setTime(1000);
      const relay = yield* Relay;
      const closed: number[] = [];
      const first = new OrderedSocket(1, closed);
      const second = new OrderedSocket(2, closed);
      yield* relay.open(first);
      const connection = yield* relay.open(second);
      yield* connection?.disconnected ?? Effect.void;
      yield* TestClock.adjust(500);
      expect(closed).toEqual([1]);
      expect(second.events).toEqual([]);
    }),
  ),
);

it.effect(
  "a handshake moves the deadline later and a refresh moves it again",
  () =>
    harness(
      Effect.gen(function* () {
        yield* TestClock.setTime(1000);
        const relay = yield* Relay;
        const waiting = new FakeSocket();
        yield* relay.open(waiting);
        const held = yield* peer(relay, claims({ expires_at_ms: 3000 }));
        yield* TestClock.adjust(500);
        expect(waiting.events.at(-1)).toEqual({ type: "closed", code: 1008 });
        expect(held.events.at(-1)).toMatchObject({
          type: "hello",
          status: "ok",
        });
        yield* held.refresh(claims({ grant_seq: 2, expires_at_ms: 5000 }));
        yield* TestClock.adjust(1499);
        expect(held.events.at(-1)).toMatchObject({
          type: "grant_result",
          status: "applied",
        });
        yield* TestClock.adjust(2001);
        expect(held.events.at(-1)).toEqual({ type: "closed", code: 1008 });
      }),
    ),
);

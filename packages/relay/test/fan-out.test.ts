import { expect, spyOn } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { Relay } from "../src/index";
import { claims, FakeSocket, harness, peer } from "./fixtures";

class RecordingSocket extends FakeSocket {
  readonly texts: string[] = [];
  constructor() {
    super();
    const deliver = this.send;
    this.send = (text: string) => {
      this.texts.push(text);
      return deliver(text);
    };
  }
}

const draft = {
  type: "draft_cursor",
  v: 1,
  hub: { kind: "session", id: "session-A" },
  cursor: { revision: 5, anchor: 1, head: 3 },
} as const;

it.effect("encodes a published frame once for every viewer", () =>
  harness(
    Effect.gen(function* () {
      yield* TestClock.setTime(1000);
      const relay = yield* Relay;
      const author = yield* peer(relay);
      const viewers = [];
      for (let index = 0; index < 6; index++) {
        const viewer = yield* peer(
          relay,
          claims({ subject: { kind: "user", id: `viewer-${index}` } }),
          undefined,
          new RecordingSocket(),
        );
        yield* viewer.subscribe();
        viewers.push(viewer);
      }
      yield* author.subscribe();
      const marks = viewers.map((viewer) => viewer.events.length);
      const stringify = spyOn(JSON, "stringify");
      try {
        yield* author.send(draft);
        const encodes = stringify.mock.calls.filter(
          ([value]) =>
            typeof value === "object" &&
            value !== null &&
            "connection_id" in value &&
            "type" in value &&
            value.type === "draft_cursor",
        );
        expect(encodes).toHaveLength(1);
      } finally {
        stringify.mockRestore();
      }
      const texts = viewers.map((viewer) => {
        const socket = viewer.socket as RecordingSocket;
        return socket.texts.at(-1);
      });
      expect(texts[0]).toContain('"type":"draft_cursor"');
      expect(new Set(texts).size).toBe(1);
      viewers.forEach((viewer, index) => {
        expect(viewer.events.slice(marks[index])).toEqual([
          expect.objectContaining({
            type: "draft_cursor",
            cursor: draft.cursor,
            user_id: "user-A",
            ttl_ms: 100,
          }),
        ]);
      });
    }),
  ),
);

it.effect(
  "keeps per-viewer ttl when viewers' grants end at different times",
  () =>
    harness(
      Effect.gen(function* () {
        yield* TestClock.setTime(1000);
        const relay = yield* Relay;
        const author = yield* peer(relay);
        const short = yield* peer(
          relay,
          claims({
            subject: { kind: "user", id: "short" },
            expires_at_ms: 1040,
          }),
        );
        const long = yield* peer(
          relay,
          claims({ subject: { kind: "user", id: "long" } }),
        );
        yield* short.subscribe();
        yield* long.subscribe();
        yield* author.subscribe();
        yield* author.send(draft);
        expect(short.events.at(-1)).toMatchObject({
          type: "draft_cursor",
          ttl_ms: 40,
        });
        expect(long.events.at(-1)).toMatchObject({
          type: "draft_cursor",
          ttl_ms: 100,
        });
      }),
    ),
);

it.effect(
  "a viewer whose socket throws does not stop delivery to the rest",
  () =>
    harness(
      Effect.gen(function* () {
        yield* TestClock.setTime(1000);
        const relay = yield* Relay;
        const author = yield* peer(relay);
        const broken = new FakeSocket();
        const faulty = yield* peer(
          relay,
          claims({ subject: { kind: "user", id: "faulty" } }),
          undefined,
          broken,
        );
        const healthy = yield* peer(
          relay,
          claims({ subject: { kind: "user", id: "healthy" } }),
        );
        yield* faulty.subscribe();
        yield* healthy.subscribe();
        yield* author.subscribe();
        broken.send = () => {
          throw new Error("socket defect");
        };
        yield* author.send(draft);
        expect(broken.events.at(-1)).toEqual({ type: "closed", code: 1006 });
        expect(healthy.events.at(-1)).toMatchObject({ type: "draft_cursor" });
      }),
    ),
);

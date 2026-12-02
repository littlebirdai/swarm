import { expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { Relay } from "../src/index";
import { capabilities, claims, harness, peer } from "./fixtures";

const docHub = { kind: "session", id: "doc:doc-1" } as const;
const otherDoc = { kind: "session", id: "doc:doc-2" } as const;
const commentHub = { kind: "session", id: "comment:conv-1:msg-1" } as const;
const offered = [...capabilities, "draft_preview", "draft_claim"];

it.effect(
  "doc hubs carry editor cursors to their own subscribers and nowhere else",
  () =>
    harness(
      Effect.gen(function* () {
        yield* TestClock.setTime(1000);
        const relay = yield* Relay;
        const grant = (
          id: string,
          hub: { kind: "session"; id: string } = docHub,
        ) =>
          claims({
            subject: { kind: "user", id },
            expires_at_ms: 61_000,
            grants: [{ ...hub, publish: ["presence", "draft_cursor"] }],
          });
        const writer = yield* peer(relay, grant("writer"), offered);
        const reader = yield* peer(relay, grant("reader"), offered);
        const outsider = yield* peer(
          relay,
          grant("outsider", otherDoc),
          offered,
        );
        yield* writer.subscribe(docHub);
        yield* reader.subscribe(docHub);
        yield* outsider.subscribe(docHub);
        expect(outsider.events.at(-1)).toMatchObject({
          type: "subscription",
          hub: docHub,
          status: "denied",
        });
        yield* outsider.subscribe(otherDoc);

        yield* writer.send({
          type: "presence",
          v: 1,
          hub: docHub,
          state: "active",
          in_draft: false,
        });
        yield* writer.send({
          type: "draft_cursor",
          v: 1,
          hub: docHub,
          cursor: { revision: 4, anchor: 3, head: 9 },
        });
        yield* writer.send({
          type: "draft_preview",
          v: 1,
          hub: docHub,
          preview: { text: "not granted" },
        });

        expect(reader.events.slice(-2)).toEqual([
          expect.objectContaining({
            type: "presence",
            hub: docHub,
            user_id: "writer",
          }),
          expect.objectContaining({
            type: "draft_cursor",
            hub: docHub,
            user_id: "writer",
            cursor: { revision: 4, anchor: 3, head: 9 },
          }),
        ]);
        expect(
          outsider.events.filter(
            (event) => "user_id" in event && event.user_id === "writer",
          ),
        ).toEqual([]);
      }),
    ),
);

it.effect(
  "draft previews and claims reach subscribers, and a null preview clears with no lifetime",
  () =>
    harness(
      Effect.gen(function* () {
        yield* TestClock.setTime(1000);
        const relay = yield* Relay;
        const grant = (id: string) =>
          claims({
            subject: { kind: "user", id },
            expires_at_ms: 61_000,
            grants: [
              {
                ...commentHub,
                publish: ["presence", "draft_preview", "draft_claim"],
              },
            ],
          });
        const typist = yield* peer(relay, grant("typist"), offered);
        const watcher = yield* peer(relay, grant("watcher"), offered);
        yield* typist.subscribe(commentHub);
        yield* watcher.subscribe(commentHub);

        yield* typist.send({
          type: "draft_preview",
          v: 1,
          hub: commentHub,
          preview: { text: "looks good" },
        });
        yield* typist.send({
          type: "draft_claim",
          v: 1,
          hub: commentHub,
          claim: { user_id: "watcher", text: "ship it", how: "joint" },
        });
        yield* typist.send({
          type: "draft_preview",
          v: 1,
          hub: commentHub,
          preview: null,
        });

        expect(watcher.events.slice(-3)).toEqual([
          expect.objectContaining({
            type: "draft_preview",
            user_id: "typist",
            preview: { text: "looks good" },
            ttl_ms: expect.any(Number),
          }),
          expect.objectContaining({
            type: "draft_claim",
            user_id: "typist",
            claim: { user_id: "watcher", text: "ship it", how: "joint" },
          }),
          expect.objectContaining({
            type: "draft_preview",
            user_id: "typist",
            preview: null,
            ttl_ms: 0,
          }),
        ]);
        expect(
          (watcher.events.at(-3) as { ttl_ms: number }).ttl_ms,
        ).toBeGreaterThan(0);
      }),
    ),
);

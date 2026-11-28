import { expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fileTranscriptSpool,
  TranscriptUplink,
} from "@codecast/edge-client/effect";
import {
  EDGE_PROTOCOL_VERSION,
  type TranscriptAppendRequest,
} from "@codecast/edge-contract";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import { adjust } from "effect/testing/TestClock";
import { SupervisorBus, attachTranscriptUplinkToBus } from "../src/effect";

function makeTempSpool() {
  const dir = mkdtempSync(join(tmpdir(), "uplink-bus-"));
  return { dir, path: join(dir, "spool.json") };
}

it.effect(
  "routes transcript append and replay waits across SupervisorBus",
  () =>
    Effect.gen(function* () {
      const temp = makeTempSpool();
      const sent: TranscriptAppendRequest[] = [];
      const layer = Layer.effectDiscard(attachTranscriptUplinkToBus()).pipe(
        Layer.provideMerge(
          TranscriptUplink.layer({
            spool: fileTranscriptSpool(temp.path),
            send: async (batch) => {
              sent.push(batch);
              return {
                v: EDGE_PROTOCOL_VERSION,
                batch_id: batch.batch_id,
                results: batch.writes.map((write) => ({
                  status: "applied",
                  inserted: write.messages.length,
                  ids: write.messages.map((_, index) => `id-${index}`),
                })),
              };
            },
          }),
        ),
        Layer.provideMerge(SupervisorBus.layer),
      );
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const bus = yield* SupervisorBus;
          const appendFiber = yield* Effect.forkChild(
            bus.request(
              {
                kind: "edge.transcript.append",
                request_id: "append-1",
                write: {
                  conversation_id: "conv-1",
                  messages: [
                    { role: "user", message_uuid: "u1", content: "hi" },
                  ],
                },
              },
              "edge.transcript.append.result",
              (reply) => reply.request_id === "append-1",
            ),
          );
          yield* adjust("250 millis");
          const appendReply = yield* Fiber.join(appendFiber);
          expect(appendReply).toEqual({
            kind: "edge.transcript.append.result",
            request_id: "append-1",
            ok: true,
            submission: { status: "applied", inserted: 1, ids: ["id-0"] },
          });
          expect(sent).toHaveLength(1);

          const waitReply = yield* bus.request(
            {
              kind: "edge.transcript.replay.wait",
              request_id: "wait-1",
              conversation_id: "conv-1",
            },
            "edge.transcript.replay.wait.result",
            (reply) => reply.request_id === "wait-1",
          );
          expect(waitReply).toEqual({
            kind: "edge.transcript.replay.wait.result",
            request_id: "wait-1",
            ok: true,
          });
        }).pipe(Effect.provide(layer)),
        Effect.sync(() => {
          rmSync(temp.dir, { recursive: true, force: true });
        }),
      );
    }),
);

it.effect("publishes detach notice when spool startup read fails", () =>
  Effect.gen(function* () {
    const temp = makeTempSpool();
    const attachLayer = Layer.effectDiscard(attachTranscriptUplinkToBus()).pipe(
      Layer.provide(
        TranscriptUplink.layer({
          spool: {
            path: temp.path,
            read: async () => {
              const error = new Error(
                "unreadable spool",
              ) as NodeJS.ErrnoException;
              error.code = "EPERM";
              throw error;
            },
            save: async () => {},
            clear: async () => {},
            quarantine: async () => `${temp.path}.bad`,
          },
          send: async () => ({
            v: EDGE_PROTOCOL_VERSION,
            batch_id: "unused",
            results: [],
          }),
          fallback: async () => ({ status: "applied", inserted: 0, ids: [] }),
        }),
      ),
    );
    yield* Effect.ensuring(
      Effect.gen(function* () {
        const bus = yield* SupervisorBus;
        const subscription = yield* bus.subscribe();
        const next = yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Layer.build(attachLayer);
            for (;;) {
              const msg = yield* PubSub.take(subscription);
              if (msg.kind === "edge.transcript.uplink.detach") return msg;
            }
          }),
        );
        expect(next.kind).toBe("edge.transcript.uplink.detach");
        expect(next.spool_path).toBe(temp.path);
      }).pipe(Effect.provide(SupervisorBus.layer)),
      Effect.sync(() => {
        rmSync(temp.dir, { recursive: true, force: true });
      }),
    );
  }),
);

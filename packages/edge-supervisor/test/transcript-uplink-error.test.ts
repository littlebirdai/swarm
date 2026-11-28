import { expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import {
  SupervisorBus,
  transcriptUplinkBusError,
  transcriptUplinkDetach,
} from "../src/effect";

it.effect(
  "normalizes uplink failures so every reply passes bus validation",
  () =>
    Effect.gen(function* () {
      const bus = yield* SupervisorBus;
      const awkward = [
        { message: "a", retryAfterMs: -40, spoolPath: "" },
        { message: "b", retryAfterMs: 12.7, spoolPath: "/tmp/spool.json" },
        { message: "c", retryAfterMs: Number.NaN, retryable: "yes" },
        { message: "d", retryAfterMs: Number.POSITIVE_INFINITY },
      ];
      const mapped = awkward.map(transcriptUplinkBusError);
      expect(mapped).toEqual([
        { ok: false, retryable: false, message: "a", retry_after_ms: 0 },
        {
          ok: false,
          retryable: false,
          message: "b",
          retry_after_ms: 12,
          spool_path: "/tmp/spool.json",
        },
        { ok: false, retryable: false, message: "c" },
        { ok: false, retryable: false, message: "d" },
      ]);
      for (const [index, error] of mapped.entries()) {
        yield* bus.publish({
          kind: "edge.transcript.append.result",
          request_id: `r-${index}`,
          ...error,
        });
      }
      yield* bus.publish(transcriptUplinkDetach("spool unreadable", ""));
      expect(transcriptUplinkDetach("spool unreadable", "")).toEqual({
        kind: "edge.transcript.uplink.detach",
        message: "spool unreadable",
      });

      const raw = yield* Effect.result(
        bus.publish({
          kind: "edge.transcript.append.result",
          request_id: "raw",
          ok: false,
          retryable: false,
          message: "raw",
          retry_after_ms: -1,
          spool_path: "",
        }),
      );
      expect(raw._tag).toBe("Failure");
    }).pipe(Effect.provide(SupervisorBus.layer)),
);

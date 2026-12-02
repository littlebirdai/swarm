import { expect, test } from "bun:test";
import type { RelayEvent } from "@codecast/relay-client";
import {
  applyRelayViewerSignal,
  applyRelayViewerStatus,
  relayViewerRows,
  relayViewerRowsSig,
  type RelayViewerSessionState,
} from "../relay-viewer-presence-slice";

const conv = "conv-1";
const hubId = "viewer:conv-1";
const hub = { kind: "session", id: hubId } as const;
const peer = { _id: "ann", name: "Ann" };

function signal(type: string, seq: number, payload: object) {
  return {
    v: 1,
    hub,
    type,
    user_id: "ann",
    connection_id: "ann-tab",
    seq,
    ttl_ms: 15_000,
    ...payload,
  } as unknown as RelayEvent["signal"];
}

function world() {
  const map: Record<string, RelayViewerSessionState | undefined> = {};
  applyRelayViewerStatus(map, conv, "me", hubId, "ready");
  const apply = (type: RelayEvent["type"], s: RelayEvent["signal"]) =>
    applyRelayViewerSignal(
      map,
      conv,
      "me",
      hubId,
      { type, signal: s } as RelayEvent,
      1_000,
    );
  apply("signal", signal("presence", 1, { state: "active", in_draft: false }));
  const claim = (seq: number) =>
    signal("draft_claim", seq, {
      claim: { user_id: "me", text: `part ${seq}`, how: "joint" },
    });
  return { map, apply, claim };
}

test("the ninth and later claims still change the row signature", () => {
  const { map, apply, claim } = world();
  const sigs: string[] = [];
  for (let seq = 2; seq <= 12; seq++) {
    apply("signal", claim(seq));
    sigs.push(relayViewerRowsSig(map[conv], [peer]));
  }
  expect(new Set(sigs).size).toBe(sigs.length);
  const claims = relayViewerRows(map[conv], [peer])[0].claims ?? [];
  expect(claims).toHaveLength(8);
  expect(claims.at(-1)).toMatchObject({ text: "part 12", seq: 12 });
});

test("an expired claim leaves the row, and later claims stay", () => {
  const { map, apply, claim } = world();
  apply("signal", claim(2));
  apply("signal", claim(3));
  apply("removed", claim(2));
  expect(
    relayViewerRows(map[conv], [peer])[0].claims?.map((c) => c.text),
  ).toEqual(["part 3"]);
  apply("removed", claim(3));
  expect(relayViewerRows(map[conv], [peer])[0].claims).toBeUndefined();
});

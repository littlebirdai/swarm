import { expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import {
  RELAY_MAX_TERMINAL_FRAME_BYTES,
  TERMINAL_MAX_INPUT_BYTES,
  TERMINAL_MAX_PENDING_INPUTS,
  terminalViewerPublish,
  type TerminalRung,
} from "@codecast/relay-contract";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { Relay } from "../src/index";
import { claims, FakeSocket, harness, peer } from "./fixtures";

const pane = { kind: "terminal", id: "pane-A" } as const;
const otherPane = { kind: "terminal", id: "pane-B" } as const;
const terminalCapabilities = [
  "terminal_frame",
  "terminal_clipboard",
  "terminal_watch",
  "terminal_input",
];

function machineClaims(
  publish: Array<"terminal_frame" | "terminal_clipboard"> = [
    "terminal_frame",
    "terminal_clipboard",
  ],
  hub: { kind: "terminal"; id: string } = pane,
) {
  return claims({
    subject: { kind: "machine", id: "device-A" },
    grants: [{ ...hub, publish }],
  });
}

function viewerClaims(
  rung: TerminalRung,
  id = `viewer-${rung}`,
  hub: { kind: "terminal"; id: string } = pane,
) {
  return claims({
    subject: { kind: "user", id },
    grants: [{ ...hub, publish: terminalViewerPublish(rung) }],
  });
}

function frame(frame_seq: number, text = `screen ${frame_seq}`) {
  return {
    v: 1 as const,
    type: "terminal_frame" as const,
    hub: pane,
    frame_seq,
    screen: { text, cols: 80, rows: 24, cursor_x: 0, cursor_y: 0 },
    error: null,
  };
}

function input(input_seq: number, data = "61", stream_id = "stream-1") {
  return {
    v: 1 as const,
    type: "terminal_input" as const,
    hub: pane,
    stream_id,
    input_seq,
    data,
  };
}

function ofType(events: readonly { type: string }[], type: string) {
  return events.filter((event) => event.type === type) as any[];
}

const setup = Effect.fn("setup")(function* () {
  yield* TestClock.setTime(1000);
  const relay = yield* Relay;
  const machine = yield* peer(relay, machineClaims(), terminalCapabilities);
  const owner = yield* peer(relay, viewerClaims("owner"), terminalCapabilities);
  const viewer = yield* peer(relay, viewerClaims("view"), terminalCapabilities);
  yield* machine.subscribe(pane);
  yield* owner.subscribe(pane);
  yield* viewer.subscribe(pane);
  return { relay, machine, owner, viewer };
});

it.effect(
  "sends frames to viewers only and keystrokes to the machine only",
  () =>
    harness(
      Effect.gen(function* () {
        const { machine, owner, viewer } = yield* setup();
        yield* machine.send(frame(1));
        yield* owner.send(input(1));
        yield* owner.send({
          v: 1,
          type: "terminal_watch",
          hub: pane,
          interactive: true,
          stream_id: "stream-1",
        });
        expect(ofType(owner.events, "terminal_frame")).toHaveLength(1);
        expect(ofType(viewer.events, "terminal_frame")[0]).toMatchObject({
          frame_seq: 1,
          machine_id: "device-A",
        });
        expect(ofType(machine.events, "terminal_frame")).toHaveLength(0);
        expect(ofType(machine.events, "terminal_input")[0]).toMatchObject({
          user_id: "viewer-owner",
          stream_id: "stream-1",
          input_seq: 1,
          data: "61",
        });
        expect(ofType(machine.events, "terminal_watch")).toHaveLength(1);
        for (const peer of [owner, viewer]) {
          expect(ofType(peer.events, "terminal_input")).toHaveLength(0);
          expect(ofType(peer.events, "terminal_watch")).toHaveLength(0);
        }
      }),
    ),
);

it.effect("a view, suggest or drive viewer cannot type", () =>
  harness(
    Effect.gen(function* () {
      const { relay, machine } = yield* setup();
      for (const rung of ["view", "suggest", "drive"] as const) {
        const reader = yield* peer(
          relay,
          viewerClaims(rung, `reader-${rung}`),
          terminalCapabilities,
        );
        yield* reader.subscribe(pane);
        yield* reader.send(input(1));
        yield* reader.send({
          v: 1,
          type: "terminal_watch",
          hub: pane,
          interactive: false,
          stream_id: `s-${rung}`,
        });
      }
      expect(ofType(machine.events, "terminal_input")).toHaveLength(0);
      expect(ofType(machine.events, "terminal_watch")).toHaveLength(3);
      const typist = yield* peer(
        relay,
        viewerClaims("type", "typist"),
        terminalCapabilities,
      );
      yield* typist.subscribe(pane);
      yield* typist.send(input(1));
      expect(ofType(machine.events, "terminal_input")).toHaveLength(1);
    }),
  ),
);

it.effect("a viewer cannot publish frames and a machine cannot type", () =>
  harness(
    Effect.gen(function* () {
      const { relay, machine, owner, viewer } = yield* setup();
      yield* owner.send(frame(7));
      expect(ofType(viewer.events, "terminal_frame")).toHaveLength(0);
      const machineWithInput = yield* peer(
        relay,
        machineClaims([]),
        terminalCapabilities,
      );
      yield* machineWithInput.subscribe(pane);
      yield* machineWithInput.send(frame(8));
      yield* machine.send(input(1));
      expect(ofType(viewer.events, "terminal_frame")).toHaveLength(0);
      expect(ofType(machine.events, "terminal_input")).toHaveLength(0);
    }),
  ),
);

it.effect("a grant for another pane can neither read nor write this one", () =>
  harness(
    Effect.gen(function* () {
      const { relay, machine } = yield* setup();
      const stranger = yield* peer(
        relay,
        viewerClaims("owner", "stranger", otherPane),
        terminalCapabilities,
      );
      yield* stranger.subscribe(pane);
      expect(stranger.events.at(-1)).toMatchObject({
        type: "subscription",
        status: "denied",
      });
      yield* stranger.send(input(1));
      yield* machine.send(frame(1));
      expect(ofType(machine.events, "terminal_input")).toHaveLength(0);
      expect(ofType(stranger.events, "terminal_frame")).toHaveLength(0);
    }),
  ),
);

it.effect("an expired grant stops frames and keystrokes", () =>
  harness(
    Effect.gen(function* () {
      const { machine, owner } = yield* setup();
      yield* TestClock.setTime(20_001);
      yield* owner.send(input(1));
      yield* machine.send(frame(1));
      expect(ofType(machine.events, "terminal_input")).toHaveLength(0);
      expect(ofType(owner.events, "terminal_frame")).toHaveLength(0);
      expect(owner.events.at(-1)).toEqual({ type: "closed", code: 1008 });
    }),
  ),
);

it.effect("an oversized frame or keystroke closes the sender", () =>
  harness(
    Effect.gen(function* () {
      const { relay, owner, viewer } = yield* setup();
      yield* viewer.connection.receive(
        JSON.stringify(frame(1)).padEnd(RELAY_MAX_TERMINAL_FRAME_BYTES + 1),
      );
      expect(viewer.events.at(-1)).toEqual({ type: "closed", code: 1009 });
      yield* owner.send(input(1, "61".repeat(TERMINAL_MAX_INPUT_BYTES + 1)));
      expect(owner.events.at(-1)).toEqual({ type: "closed", code: 1002 });
      const machine = yield* peer(relay, machineClaims(), terminalCapabilities);
      yield* machine.subscribe(pane);
      yield* machine.send(frame(2, "a".repeat(200_000)));
      expect(machine.events.at(-1)).toEqual({ type: "closed", code: 1009 });
    }),
  ),
);

it.effect(
  "a paused viewer holds one frame per pane and gets the newest one",
  () =>
    harness(
      Effect.gen(function* () {
        yield* TestClock.setTime(1000);
        const relay = yield* Relay;
        const machine = yield* peer(
          relay,
          machineClaims(),
          terminalCapabilities,
        );
        const slowSocket = new FakeSocket();
        const slow = yield* peer(
          relay,
          viewerClaims("view", "slow"),
          terminalCapabilities,
          slowSocket,
        );
        yield* machine.subscribe(pane);
        slowSocket.pauseOnNextSend = true;
        yield* slow.subscribe(pane);
        for (let seq = 1; seq <= 100; seq++)
          yield* machine.send(frame(seq, `screen ${seq} `.repeat(500)));
        expect(ofType(slow.events, "terminal_frame")).toHaveLength(0);
        yield* slow.connection.writable;
        const frames = ofType(slow.events, "terminal_frame");
        expect(frames.map((item) => item.frame_seq)).toEqual([100]);
      }),
    ),
);

it.effect("a late viewer gets the newest frame at once", () =>
  harness(
    Effect.gen(function* () {
      const { relay, machine } = yield* setup();
      yield* machine.send(frame(1));
      yield* machine.send(frame(2));
      const late = yield* peer(
        relay,
        viewerClaims("view", "late"),
        terminalCapabilities,
      );
      yield* late.subscribe(pane);
      expect(
        ofType(late.events, "terminal_frame").map((item) => item.frame_seq),
      ).toEqual([2]);
    }),
  ),
);

it.effect("a repeated keystroke sequence on one connection is dropped", () =>
  harness(
    Effect.gen(function* () {
      const { machine, owner } = yield* setup();
      yield* owner.send(input(1, "61"));
      yield* owner.send(input(1, "61"));
      yield* owner.send(input(2, "62"));
      yield* owner.send(input(2, "62"));
      yield* owner.send(input(3, "63", "stream-2"));
      expect(
        ofType(machine.events, "terminal_input").map((item) => [
          item.stream_id,
          item.input_seq,
        ]),
      ).toEqual([
        ["stream-1", 1],
        ["stream-1", 2],
        ["stream-2", 3],
      ]);
    }),
  ),
);

it.effect(
  "a machine that falls a full keystroke queue behind is closed, never skipped",
  () =>
    harness(
      Effect.gen(function* () {
        yield* TestClock.setTime(1000);
        const relay = yield* Relay;
        const machineSocket = new FakeSocket();
        const machine = yield* peer(
          relay,
          machineClaims(),
          terminalCapabilities,
          machineSocket,
        );
        const owner = yield* peer(
          relay,
          viewerClaims("owner"),
          terminalCapabilities,
        );
        machineSocket.pauseOnNextSend = true;
        yield* machine.subscribe(pane);
        yield* owner.subscribe(pane);
        for (let seq = 1; seq <= TERMINAL_MAX_PENDING_INPUTS; seq++)
          yield* owner.send(input(seq));
        expect(machine.events.at(-1)).toMatchObject({ type: "subscription" });
        yield* owner.send(input(TERMINAL_MAX_PENDING_INPUTS + 1));
        expect(machine.events.at(-1)).toEqual({ type: "closed", code: 1013 });
        yield* owner.send(input(TERMINAL_MAX_PENDING_INPUTS + 2));
        yield* machine.connection.writable;
        expect(ofType(machine.events, "terminal_input")).toEqual([]);
      }),
      { queueCapacity: 256 },
    ),
);

it.effect(
  "a clipboard offer queued before a downgrade to watch-only is not sent",
  () =>
    harness(
      Effect.gen(function* () {
        yield* TestClock.setTime(1000);
        const relay = yield* Relay;
        const machine = yield* peer(
          relay,
          machineClaims(),
          terminalCapabilities,
        );
        const typistSocket = new FakeSocket();
        const typist = yield* peer(
          relay,
          viewerClaims("owner", "typist"),
          terminalCapabilities,
          typistSocket,
        );
        yield* machine.subscribe(pane);
        typistSocket.pauseOnNextSend = true;
        yield* typist.subscribe(pane);
        yield* machine.send({
          v: 1,
          type: "terminal_clipboard",
          hub: pane,
          text: "copied",
        });
        yield* typist.refresh(
          claims({
            subject: { kind: "user", id: "typist" },
            issued_at_ms: 2,
            grant_seq: 2,
            grants: [{ ...pane, publish: terminalViewerPublish("view") }],
          }),
        );
        yield* typist.connection.writable;
        expect(ofType(typist.events, "grant_result")).toHaveLength(1);
        expect(ofType(typist.events, "terminal_clipboard")).toEqual([]);
      }),
    ),
);

it.effect("a clipboard offer reaches only viewers who may type", () =>
  harness(
    Effect.gen(function* () {
      const { machine, owner, viewer } = yield* setup();
      yield* machine.send({
        v: 1,
        type: "terminal_clipboard",
        hub: pane,
        text: "copied",
      });
      expect(ofType(owner.events, "terminal_clipboard")).toHaveLength(1);
      expect(ofType(viewer.events, "terminal_clipboard")).toHaveLength(0);
    }),
  ),
);

it.effect(
  "a paused viewer holds one frame per pane even across a machine reconnect",
  () =>
    harness(
      Effect.gen(function* () {
        yield* TestClock.setTime(1000);
        const relay = yield* Relay;
        const first = yield* peer(relay, machineClaims(), terminalCapabilities);
        const second = yield* peer(
          relay,
          machineClaims(),
          terminalCapabilities,
        );
        const slowSocket = new FakeSocket();
        const slow = yield* peer(
          relay,
          viewerClaims("view", "slow"),
          terminalCapabilities,
          slowSocket,
        );
        yield* first.subscribe(pane);
        yield* second.subscribe(pane);
        slowSocket.pauseOnNextSend = true;
        yield* slow.subscribe(pane);
        yield* first.send(frame(1));
        yield* second.send(frame(2));
        yield* slow.connection.writable;
        expect(
          ofType(slow.events, "terminal_frame").map((item) => item.frame_seq),
        ).toEqual([2]);
      }),
    ),
);

it.effect("a full queue drops other signals before any keystroke", () =>
  harness(
    Effect.gen(function* () {
      yield* TestClock.setTime(1000);
      const relay = yield* Relay;
      const machineSocket = new FakeSocket();
      const machine = yield* peer(
        relay,
        machineClaims(),
        terminalCapabilities,
        machineSocket,
      );
      const owner = yield* peer(
        relay,
        viewerClaims("owner"),
        terminalCapabilities,
      );
      machineSocket.pauseOnNextSend = true;
      yield* machine.subscribe(pane);
      yield* owner.subscribe(pane);
      for (let seq = 1; seq <= 3; seq++) yield* owner.send(input(seq));
      yield* owner.send({
        v: 1,
        type: "terminal_watch",
        hub: pane,
        interactive: true,
        stream_id: "stream-1",
      });
      yield* machine.connection.writable;
      expect(
        ofType(machine.events, "terminal_input").map((item) => item.input_seq),
      ).toEqual([1, 2, 3]);
    }),
    { queueCapacity: 3 },
  ),
);

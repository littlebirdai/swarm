import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { TERMINAL_MAX_INPUT_BYTES } from "@codecast/relay-contract";
import {
  connectRemotePane,
  REMOTE_PANE_ERRORS,
  type RemotePaneFrame,
} from "../terminal/remotePane";
import { hexToBytes } from "@codecast/daemon/terminalStream";
import { getFunctionName } from "convex/server";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const flushed = () => sleep(90);
const HUB = "pane_abc";

class RelaySocket {
  static all: RelaySocket[] = [];
  sent: any[] = [];
  closed = false;
  seq = 0;
  readonly listeners = new Map<string, ((event: any) => void)[]>();
  constructor(readonly url: string) {
    RelaySocket.all.push(this);
    queueMicrotask(() => this.emit("open"));
  }
  addEventListener(type: string, handler: (event: any) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), handler]);
  }
  emit(type: string, event: any = {}) {
    for (const handler of this.listeners.get(type) ?? []) handler(event);
  }
  message(frame: object) {
    this.emit("message", { data: JSON.stringify(frame) });
  }
  send(text: string) {
    const frame = JSON.parse(text);
    this.sent.push(frame);
    if (frame.type === "connect")
      this.message({
        type: "hello",
        status: "ok",
        version: 1,
        capabilities: frame.capabilities,
        connection_id: "viewer",
        ttl_ms: 60_000,
      });
    if (frame.type === "subscribe")
      this.message({
        v: 1,
        type: "subscription",
        status: "subscribed",
        hub: frame.hub,
      });
  }
  close() {
    this.closed = true;
  }
  frame(
    text: string | null,
    error: string | null = null,
    cursor = { x: 1, y: 2 },
    frameSeq?: number,
  ) {
    this.message({
      v: 1,
      type: "terminal_frame",
      hub: { kind: "terminal", id: HUB },
      connection_id: "machine",
      machine_id: "device-1",
      seq: ++this.seq,
      ttl_ms: 10_000,
      frame_seq: frameSeq ?? this.seq,
      screen:
        text === null
          ? null
          : {
              text,
              cols: 80,
              rows: 24,
              cursor_x: cursor.x,
              cursor_y: cursor.y,
            },
      error,
    });
  }
  sentOf(type: string) {
    return this.sent.filter((frame) => frame.type === type);
  }
}

function fakeConvex(grant: object | (() => object)) {
  const calls: string[] = [];
  return {
    calls,
    client: {
      mutation: async (fn: any) => {
        const name = getFunctionName(fn);
        calls.push(name);
        if (name !== "terminalStream:mintTerminalViewer")
          return { ok: true, dispatched: true, hub: HUB };
        const value = typeof grant === "function" ? grant() : grant;
        if (value instanceof Error) throw value;
        return value;
      },
    },
  };
}

const ownerGrant = {
  status: "ok",
  url: "wss://relay.test/relay",
  token: "signed.token",
  hub: HUB,
  publish: ["terminal_watch", "terminal_input"],
  omitted: [],
};

const errors: string[] = [];
const frames: RemotePaneFrame[] = [];
const states: Array<[string, boolean]> = [];
let open: Array<{ close: () => void }> = [];

beforeEach(() => {
  errors.length = 0;
  frames.length = 0;
  states.length = 0;
  RelaySocket.all = [];
});
afterEach(() => {
  open.forEach((c) => c.close());
  open = [];
});

async function connect(grant: object | (() => object) = ownerGrant) {
  const convex = fakeConvex(grant);
  const conn = connectRemotePane(
    {
      convex: convex.client,
      deviceId: "dev1",
      target: "cc-x",
      WebSocket: RelaySocket as any,
    },
    {
      onFrame: (f) => void frames.push(f),
      onError: (m) => void errors.push(m),
      onState: (state, canType) => void states.push([state, canType]),
    },
  );
  open.push(conn);
  await sleep(10);
  return { conn, socket: RelaySocket.all.at(-1), convex };
}

const typed = (socket: RelaySocket) =>
  socket
    .sentOf("terminal_input")
    .flatMap((frame) => hexToBytes(frame.data) ?? []);

describe("remote pane over the relay", () => {
  test("frames repaint, an unchanged screen arrives as a heartbeat, and an error frame is reported", async () => {
    const { socket } = await connect();
    socket!.frame("one");
    socket!.frame("one");
    socket!.frame("two");
    socket!.frame(null, "pane is gone");
    expect(frames.map((f) => f.frame)).toEqual(["one", null, "two"]);
    expect(frames[0]).toMatchObject({ cols: 80, rows: 24, cursor_x: 1 });
    expect(errors).toEqual(["pane is gone"]);
    expect(states.map(([state]) => state)).toEqual([
      "subscribing",
      "streaming",
    ]);
  });

  test("the viewer announces itself and its focus on the pane hub", async () => {
    const { conn, socket } = await connect();
    expect(socket!.sentOf("terminal_watch").at(-1)).toMatchObject({
      hub: { kind: "terminal", id: HUB },
      interactive: false,
    });
    conn.setInteractive(true);
    expect(socket!.sentOf("terminal_watch").at(-1)).toMatchObject({
      interactive: true,
    });
  });

  test("keystrokes before the first frame are refused, not queued", async () => {
    const { conn, socket } = await connect();
    let queued = 0;
    conn.write("a", () => queued++);
    await flushed();
    expect(queued).toBe(0);
    expect(socket!.sentOf("terminal_input")).toEqual([]);
    expect(errors).toEqual([REMOTE_PANE_ERRORS.notConnected]);
  });

  test("a burst is coalesced into one ordered send and onQueued runs after it", async () => {
    const { conn, socket } = await connect();
    socket!.frame("prompt");
    let queued = 0;
    for (const ch of "hello\r") conn.write(ch, () => queued++);
    await flushed();
    conn.write("\x1b[A");
    await flushed();
    expect(queued).toBe(6);
    const inputs = socket!.sentOf("terminal_input");
    expect(inputs.map((frame) => frame.input_seq)).toEqual([1, 2]);
    expect(new Set(inputs.map((frame) => frame.stream_id)).size).toBe(1);
    expect(String.fromCharCode(...typed(socket!))).toBe("hello\r\x1b[A");
  });

  test("a paste larger than one keystroke frame is split in order", async () => {
    const { conn, socket } = await connect();
    socket!.frame("prompt");
    const paste = "x".repeat(TERMINAL_MAX_INPUT_BYTES * 2 + 10);
    conn.write(paste);
    await flushed();
    const inputs = socket!.sentOf("terminal_input");
    expect(inputs.map((frame) => frame.input_seq)).toEqual([1, 2, 3]);
    expect(typed(socket!).length).toBe(paste.length);
  });

  test("a watch-only grant never sends a keystroke", async () => {
    const { conn, socket } = await connect({
      ...ownerGrant,
      publish: ["terminal_watch"],
    });
    socket!.frame("prompt");
    conn.write("a");
    await flushed();
    expect(socket!.sentOf("terminal_input")).toEqual([]);
    expect(errors).toEqual([REMOTE_PANE_ERRORS.readOnly]);
    expect(states.at(-1)).toEqual(["streaming", false]);
  });

  test("a refused grant stops before any socket opens", async () => {
    await connect({
      status: "denied",
      omitted: [{ id: "cc-x", reason: "inaccessible" }],
    });
    expect(RelaySocket.all).toEqual([]);
    expect(errors).toEqual([REMOTE_PANE_ERRORS.unknownDevice]);
    expect(states).toEqual([["stopped", false]]);
  });

  test("opening a pane mints a grant and wakes the daemon once", async () => {
    const { convex } = await connect();
    expect(convex.calls).toEqual([
      "terminalStream:mintTerminalViewer",
      "terminalStream:wakePane",
    ]);
  });

  test("closing drops the relay socket", async () => {
    const { conn, socket } = await connect();
    conn.close();
    expect(socket!.closed).toBe(true);
    expect(states.at(-1)?.[0]).toBe("stopped");
  });

  test("a cursor move or resize repaints even when the text is the same", async () => {
    const { socket } = await connect();
    socket!.frame("prompt");
    socket!.frame("prompt", null, { x: 5, y: 2 });
    socket!.frame("prompt", null, { x: 5, y: 2 });
    expect(frames.map((f) => [f.frame, f.cursor_x])).toEqual([
      ["prompt", 1],
      ["prompt", 5],
      [null, 5],
    ]);
  });

  test("a restarted daemon's first frame is painted", async () => {
    const { socket } = await connect();
    socket!.frame("before restart", null, { x: 1, y: 2 }, 1);
    socket!.frame("after restart", null, { x: 1, y: 2 }, 1);
    expect(frames.map((f) => f.frame)).toEqual([
      "before restart",
      "after restart",
    ]);
    expect(frames[1]!.seq).toBeGreaterThan(frames[0]!.seq);
  });

  test("a renewed grant that loses typing rights is reported", async () => {
    let calls = 0;
    const { socket } = await connect(() =>
      ++calls === 1
        ? ownerGrant
        : { ...ownerGrant, publish: ["terminal_watch"] },
    );
    socket!.frame("prompt");
    expect(states.at(-1)).toEqual(["streaming", true]);
    socket!.emit("close", { code: 1006 });
    await sleep(1_200);
    expect(states.some(([, canType]) => canType === false)).toBe(true);
  });

  test("a grant request that throws stops the pane and reports once", async () => {
    await connect(() => new Error("network down"));
    expect(errors).toEqual(["network down"]);
    expect(states).toEqual([["stopped", false]]);
    expect(RelaySocket.all).toEqual([]);
  });

  test("nothing is reported after the pane is closed", async () => {
    const { conn, socket } = await connect();
    conn.close();
    socket!.frame(null, "pane is gone");
    conn.write("a");
    await flushed();
    expect(errors).toEqual([]);
  });

  test("a grant request that fails after the pane closed reports nothing", async () => {
    const convex = fakeConvex(
      () =>
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("late failure")), 20),
        ),
    );
    const conn = connectRemotePane(
      {
        convex: convex.client,
        deviceId: "dev1",
        target: "cc-x",
        WebSocket: RelaySocket as any,
      },
      { onFrame: () => {}, onError: (m) => void errors.push(m) },
    );
    conn.close();
    await sleep(40);
    expect(errors).toEqual([]);
  });
});

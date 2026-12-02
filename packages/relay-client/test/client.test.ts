import { expect, test } from "bun:test";
import { TERMINAL_CAPABILITIES, type RelayEvent } from "../src";
import { apply, harness, latestUpdate, subscribed } from "./fake-socket";
import { cursor, fakeGrant, presence, second, session } from "./fixtures";

test("opens lazily, keeps same-turn hub switches, and closes after the last unsubscribe", async () => {
  const { client, sockets, open, advance, requests } = harness();
  await advance(100);
  expect(requests).toHaveLength(0);
  const unsubscribe = client.subscribe(session, () => {});
  const other = client.subscribe(session, () => {});
  const socket = await open();
  subscribed(socket);
  expect(socket.frames.map(({ type }) => type)).toEqual([
    "connect",
    "subscribe",
  ]);
  unsubscribe();
  other();
  expect(socket.frames.at(-1)?.type).toBe("unsubscribe");
  const last = client.subscribe(second, () => {});
  await advance(0);
  apply(socket);
  expect(socket.frames).toContainEqual({
    v: 1,
    type: "subscribe",
    hub: second,
  });
  expect(sockets).toEqual([socket]);
  last();
  await advance(0);
  expect(socket.closed).toBe(true);
  await advance(60_000);
  expect(sockets).toHaveLength(1);
});

test("pause and close abort token requests and discard stale completions", async () => {
  const beforePause = Promise.withResolvers<typeof fakeGrant>();
  const afterResume = Promise.withResolvers<typeof fakeGrant>();
  let calls = 0;
  const { client, advance, requests, sockets } = harness(() =>
    calls++ ? afterResume.promise : beforePause.promise,
  );
  client.subscribe(session, () => {});
  client.pause();
  expect(requests[0][1].aborted).toBe(true);
  await advance(10_000);
  expect(requests).toHaveLength(1);
  client.resume();
  beforePause.resolve(fakeGrant);
  await advance(0);
  expect(sockets).toHaveLength(0);
  client.close();
  expect(requests[1][1].aborted).toBe(true);
  afterResume.resolve(fakeGrant);
  await advance(0);
  expect(sockets).toHaveLength(0);
});

test("requests grants in contract-sized batches and correlates refresh replies", async () => {
  const { client, open, advance, requests, sockets } = harness();
  for (let index = 0; index < 256; index++)
    client.subscribe({ ...session, id: String(index) }, () => {});
  const socket = await open();
  await advance(0);
  expect(() => client.subscribe(session, () => {})).toThrow(RangeError);
  expect(requests[0][0]).toEqual([{ ...session, id: "0" }]);
  expect(requests[1][0]).toHaveLength(16);
  const update = latestUpdate(socket);
  socket.message({
    v: 1,
    type: "grant_result",
    status: "applied",
    request_id: "unknown",
    ttl_ms: 60_000,
  });
  expect(socket.frames.filter(({ type }) => type === "subscribe")).toHaveLength(
    1,
  );
  for (let index = 1; index <= 16; index++) {
    socket.message({
      v: 1,
      type: "grant_result",
      status: "applied",
      request_id: latestUpdate(socket).request_id,
      ttl_ms: 60_000,
    });
    await advance(0);
  }
  expect(socket.frames.filter(({ type }) => type === "subscribe")).toHaveLength(
    256,
  );
  expect(Math.max(...requests.map(([hubs]) => hubs.length))).toBe(16);
  expect(sockets).toHaveLength(1);
  client.close();
});

test("isolates handlers, rejects bad or old signals, and expires ordered peer observations", async () => {
  const { client, open, advance, sockets } = harness();
  const events: RelayEvent[] = [];
  client.subscribe(session, () => {
    throw new Error("handler");
  });
  client.subscribe(session, (event) => events.push(event));
  const socket = await open();
  subscribed(socket);
  function peer<const T extends object>(signal: T) {
    return {
      connection_id: "peer",
      user_id: "user",
      seq: 1,
      ttl_ms: 100,
      ...signal,
    };
  }
  socket.message("{malformed");
  socket.message({ ...peer(presence), connection_id: "invalid id" });
  const draft = peer(cursor);
  const active = peer(presence);
  const another = { ...active, seq: 2, connection_id: "another" };
  socket.message(draft);
  socket.message(active);
  socket.message(another);
  socket.message(active);
  const left = { ...active, state: "left", ttl_ms: 0, seq: 2 } as const;
  socket.message(left);
  socket.message(active);
  const reading = peer({
    ...cursor,
    type: "reading_cursor",
    cursor: { message_id: "message", offset: 0.5 },
  });
  socket.message(reading);
  const clear = { ...reading, cursor: null, ttl_ms: 0, seq: 2 };
  socket.message(clear);
  expect(events).toEqual([
    { type: "signal", signal: draft },
    { type: "signal", signal: active },
    { type: "signal", signal: another },
    { type: "removed", signal: draft },
    { type: "signal", signal: left },
    { type: "signal", signal: reading },
    { type: "signal", signal: clear },
  ]);
  await advance(99);
  expect(events).toHaveLength(7);
  await advance(1);
  expect(events.at(-1)).toEqual({ type: "removed", signal: another });
  socket.message({ ...another, seq: 3 });
  socket.ended();
  expect(events.at(-1)).toEqual({
    type: "removed",
    signal: { ...another, seq: 3 },
  });
  expect(sockets).toHaveLength(1);
  client.close();
});

test("sends only fresh latest cursor and presence after subscription confirmation", async () => {
  const { client, open, advance } = harness();
  client.subscribe(session, () => {});
  const first = await open();
  subscribed(first);
  client.publish(presence, 2000);
  expect(first.frames.at(-1)).toEqual(presence);
  first.ended();
  client.publish({ v: 1, hub: session, type: "baton_heartbeat" }, 2000);
  client.publish(cursor, 2000);
  const latest = { ...cursor, cursor: { revision: 1, anchor: 5, head: 5 } };
  client.publish(latest, 2000);
  client.publish(presence, 200);
  client.publish(
    {
      ...cursor,
      type: "reading_cursor",
      cursor: { message_id: "msg", offset: 0.5 },
    },
    2000,
  );
  client.publish(
    { v: 1, hub: session, type: "reading_cursor", cursor: null },
    2000,
  );
  await advance(250);
  const second = await open();
  expect(second.frames.map(({ type }) => type)).toEqual([
    "connect",
    "subscribe",
  ]);
  subscribed(second);
  expect(second.frames.slice(2)).toEqual([latest]);
  second.ended();
  await advance(500);
  const third = await open();
  subscribed(third);
  expect(third.frames.map(({ type }) => type)).toEqual([
    "connect",
    "subscribe",
  ]);
  client.close();
});

test("caps queued signals and prevents WebSocket send buffer growth", async () => {
  const { client, open, advance } = harness();
  const hubs = Array.from({ length: 256 }, (_, index) => ({
    ...session,
    id: String(index),
  }));
  for (const hub of hubs) {
    client.subscribe(hub, () => {});
    client.publish({ ...presence, hub }, 60_000);
    client.publish({ ...cursor, hub }, 60_000);
  }
  for (const hub of hubs)
    client.publish({ v: 1, type: "baton_heartbeat", hub }, 60_000);
  const socket = await open();
  subscribed(socket, hubs[0]);
  expect(
    socket.frames.filter(
      ({ type }) => type === "presence" || type === "draft_cursor",
    ),
  ).toHaveLength(0);
  for (let index = 1; index <= 16; index++) {
    await advance(0);
    socket.message({
      v: 1,
      type: "grant_result",
      status: "applied",
      request_id: latestUpdate(socket).request_id,
      ttl_ms: 60_000,
    });
  }
  subscribed(socket, hubs[255]);
  expect(socket.frames.slice(-2)).toEqual([
    { ...presence, hub: hubs[255] },
    { ...cursor, hub: hubs[255] },
  ]);
  const length = socket.frames.length;
  socket.bufferedAmount = 1_000_000;
  client.publish({ ...presence, hub: hubs[255] }, 1000);
  expect(socket.frames).toHaveLength(length);
  expect(socket.closed).toBe(true);
  client.close();
});

test("drops token_delta on full send buffer without closing shared connection, but retries on broken send", async () => {
  const { client, sockets, open } = harness();
  client.subscribe(session, () => {});
  const socket = await open(60_000, [
    "presence",
    "session_liveness",
    "token_delta",
  ]);
  subscribed(socket);

  const delta = {
    v: 1 as const,
    type: "token_delta" as const,
    hub: session,
    run: 1,
    turn: "turn-1",
    message_id: "msg-1",
    delta_seq: 1,
    text: "dropped-when-full",
  };
  const baseline = socket.frames.length;
  socket.bufferedAmount = 1_000_000;
  expect(client.publish(delta)).toBe(false);
  expect(socket.frames).toHaveLength(baseline);
  expect(socket.closed).toBe(false);

  socket.bufferedAmount = 0;
  expect(
    client.publish({ v: 1, type: "session_liveness", hub: session, run: 1 }),
  ).toBe(true);
  expect(socket.frames).toHaveLength(baseline + 1);

  socket.send = () => {
    throw new Error("socket broken");
  };
  client.publish(delta);
  expect(socket.closed).toBe(true);
  expect(sockets).toHaveLength(1);
  client.close();
});

test("uses bounded jitter, honors retry-after, and gets a fresh token for policy closes", async () => {
  const { client, sockets, open, requests, advance } = harness(undefined, 0.5);
  client.subscribe(session, () => {});
  const first = await open();
  first.message({ type: "hello", status: "unavailable", retry_after_ms: 4000 });
  client.pause();
  client.resume();
  await advance(3999);
  expect(sockets).toHaveLength(1);
  await advance(1);
  expect(sockets).toHaveLength(2);
  const delays = [750, 1500, 3000, 6000, 11250, 11250];
  for (const delay of delays) {
    const count = sockets.length;
    sockets.at(-1)!.ended(1008);
    await advance(delay - 1);
    expect(sockets).toHaveLength(count);
    await advance(1);
    expect(sockets).toHaveLength(count + 1);
  }
  expect(requests).toHaveLength(8);
  client.close();
});

test.each([1002, 1003, 1009])("stops after protocol close %i", async (code) => {
  const { client, sockets, open, advance } = harness();
  client.subscribe(session, () => {});
  (await open()).ended(code);
  client.pause();
  client.resume();
  await advance(60_000);
  expect(sockets).toHaveLength(1);
  client.close();
});

test("retries a malformed handshake and stops on an incompatible negotiated version", async () => {
  const { client, sockets, advance } = harness();
  client.subscribe(session, () => {});
  await advance(0);
  sockets[0].opened();
  sockets[0].message("{broken");
  expect(sockets[0].closed).toBe(true);
  await advance(250);
  sockets[1].opened();
  sockets[1].message({
    type: "hello",
    status: "ok",
    version: 2,
    capabilities: [],
    connection_id: "wrong",
    ttl_ms: 1000,
  });
  await advance(60_000);
  expect(sockets).toHaveLength(2);
  expect(sockets[1].closed).toBe(true);
  client.close();
});

test("refreshes on the same socket before expiry and retries a refused token", async () => {
  const { client, open, advance, requests, sockets } = harness();
  client.subscribe(session, () => {});
  const socket = await open(2000);
  await advance(999);
  expect(requests).toHaveLength(1);
  await advance(1);
  expect(requests).toHaveLength(2);
  expect(sockets).toHaveLength(1);
  socket.message({
    v: 1,
    type: "grant_result",
    status: "refused",
    code: "stale_token",
    request_id: latestUpdate(socket).request_id,
  });
  await advance(250);
  expect(requests).toHaveLength(3);
  expect(sockets).toHaveLength(2);
  client.close();
});

test("times out a stalled token request and recovers with a fresh request", async () => {
  const stalled = Promise.withResolvers<typeof fakeGrant>();
  let calls = 0;
  const { client, advance, requests, sockets } = harness(() =>
    calls++ ? Promise.resolve(fakeGrant) : stalled.promise,
  );
  client.subscribe(session, () => {});
  await advance(4999);
  expect(requests[0][1].aborted).toBe(false);
  await advance(1);
  expect(requests[0][1].aborted).toBe(true);
  await advance(250);
  stalled.resolve(fakeGrant);
  await advance(0);
  expect(sockets).toHaveLength(1);
  expect(requests).toHaveLength(2);
  client.close();
});

test("bounds handler and peer observation state", async () => {
  const { client, open, advance } = harness();
  const removed: string[] = [];
  client.subscribe(session, ({ type, signal }) => {
    if (type === "removed") removed.push(signal.connection_id);
  });
  const unsubscribes = Array.from({ length: 1023 }, () =>
    client.subscribe(session, () => {}),
  );
  expect(() => client.subscribe(session, () => {})).toThrow(RangeError);
  for (const unsubscribe of unsubscribes) unsubscribe();
  const socket = await open();
  subscribed(socket);
  for (let index = 0; index < 4097; index++) {
    socket.message({
      ...presence,
      seq: 1,
      ttl_ms: 100,
      connection_id: String(index),
      user_id: "user",
    });
  }
  expect(removed).toEqual(["0"]);
  await advance(100);
  expect(removed).toHaveLength(4097);
  client.close();
});

test("clears observations on pause and resubscribes on resume", async () => {
  const { client, open, sockets, advance } = harness();
  const events: RelayEvent[] = [];
  client.subscribe(session, (event) => events.push(event));
  const socket = await open();
  subscribed(socket);
  socket.message({
    ...presence,
    seq: 1,
    ttl_ms: 300,
    connection_id: "peer",
    user_id: "user",
  });
  client.pause();
  expect(socket.closed).toBe(true);
  expect(events.map(({ type }) => type)).toEqual(["signal", "removed"]);
  await advance(60_000);
  expect(sockets).toHaveLength(1);
  client.resume();
  const resumed = await open();
  expect(sockets).toHaveLength(2);
  expect(resumed.frames.at(-1)).toEqual({
    v: 1,
    type: "subscribe",
    hub: session,
  });
  client.close();
});

test("stops delivery of a signal when an earlier handler pauses the client", async () => {
  const { client, open } = harness();
  const received: RelayEvent[] = [];
  client.subscribe(session, ({ type }) => {
    if (type === "signal") client.pause();
  });
  client.subscribe(session, (event) => {
    received.push(event);
  });
  const socket = await open();
  subscribed(socket);
  socket.message({
    ...presence,
    seq: 1,
    ttl_ms: 300,
    connection_id: "peer",
    user_id: "user",
  });
  expect(received.map(({ type }) => type)).toEqual(["removed"]);
  client.close();
});

test("clears an expired subscription and reattaches it after the outstanding renewal", async () => {
  const { client, open, advance } = harness();
  const events: RelayEvent[] = [];
  client.subscribe(session, (event) => events.push(event));
  const socket = await open(2000);
  subscribed(socket);
  socket.message({
    ...presence,
    seq: 1,
    ttl_ms: 2000,
    connection_id: "peer",
    user_id: "user",
  });
  await advance(1000);
  socket.message({
    v: 1,
    hub: session,
    type: "subscription",
    status: "unsubscribed",
    reason: "expired",
  });
  expect(events.map(({ type }) => type)).toEqual(["signal", "removed"]);
  client.publish(presence);
  expect(socket.frames.at(-1)?.type).toBe("grant_update");
  socket.message({
    v: 1,
    type: "grant_result",
    status: "applied",
    request_id: latestUpdate(socket).request_id,
    ttl_ms: 2000,
  });
  expect(socket.frames.at(-1)?.type).toBe("subscribe");
  client.close();
});

test("reports hub status transitions across connect, ready, disconnect, denied, pause/resume, and terminal unavailability", async () => {
  let mode: "ok" | "unavailable" | "denied" = "ok";
  const statuses: string[] = [];
  const { client, open, advance, requests } = harness(
    async (hubs) => {
      if (mode === "unavailable") return { status: "unavailable" };
      if (mode === "denied") {
        return {
          status: "denied",
          omitted: hubs.map(({ id }) => ({
            id,
            reason: "inaccessible" as const,
          })),
        };
      }
      return fakeGrant;
    },
    0,
    (hub, status, meta) => {
      statuses.push(`${hub.id}:${status}${meta?.terminal ? ":terminal" : ""}`);
    },
  );

  const leave = client.subscribe(session, () => {}, {
    terminalUnavailable: true,
  });
  expect(client.status(session)).toBe("connecting");
  const first = await open();
  subscribed(first);
  expect(client.status(session)).toBe("ready");

  first.ended(1006);
  expect(client.status(session)).toBe("unavailable");

  mode = "denied";
  await advance(250);
  expect(client.status(session)).toBe("denied");
  client.pause();
  expect(client.status(session)).toBe("denied");
  client.resume();
  expect(client.status(session)).toBe("denied");
  await advance(60_000);
  expect(requests).toHaveLength(2);
  leave();

  mode = "unavailable";
  client.subscribe(session, () => {}, { terminalUnavailable: true });
  await advance(0);
  expect(client.status(session)).toBe("unavailable");
  expect(statuses).toEqual([
    `${session.id}:connecting`,
    `${session.id}:ready`,
    `${session.id}:unavailable`,
    `${session.id}:denied:terminal`,
    `${session.id}:connecting`,
    `${session.id}:unavailable:terminal`,
  ]);
  client.close();
});

test("rate_limited cancels automatic retries for that view with bounded mint calls", async () => {
  const statuses: Array<{ status: string; terminal?: boolean }> = [];
  const { client, advance, requests, open } = harness(
    async (hubs) => {
      if (hubs.some((hub) => hub.id === session.id)) {
        return { status: "rate_limited" };
      }
      return fakeGrant;
    },
    0,
    (_hub, status, meta) => {
      statuses.push({ status, ...(meta?.terminal ? { terminal: true } : {}) });
    },
  );

  const leave = client.subscribe(session, () => {}, {
    terminalUnavailable: true,
  });
  await advance(0);
  expect(client.status(session)).toBe("unavailable");
  expect(statuses.at(-1)).toEqual({ status: "unavailable", terminal: true });
  await advance(60_000);
  client.pause();
  client.resume();
  await advance(60_000);
  expect(requests).toHaveLength(1);
  leave();

  client.subscribe(second, () => {});
  const socket = await open();
  subscribed(socket, second);
  expect(client.status(second)).toBe("ready");
  expect(requests).toHaveLength(2);
  client.close();
});

test("mints hubs in separate batches by batchKey", async () => {
  const { client, open, advance, requests } = harness();
  client.pause();
  client.subscribe(session, () => {}, { batchKey: "member" });
  client.subscribe(second, () => {}, { batchKey: "shared" });
  client.resume();
  const socket = await open();
  subscribed(socket, session);
  await advance(0);
  apply(socket);
  expect(requests.map(([hubs]) => hubs)).toEqual([[session], [second]]);
  client.close();
});

test("a 1002 close moves the status to unavailable with terminal set", async () => {
  const statuses: Array<{ status: string; terminal?: boolean }> = [];
  const { client, open, advance, requests } = harness(
    async () => fakeGrant,
    0,
    (_hub, status, meta) => {
      statuses.push({ status, ...(meta?.terminal ? { terminal: true } : {}) });
    },
  );
  client.subscribe(session, () => {});
  const socket = await open();
  subscribed(socket);
  expect(client.status(session)).toBe("ready");

  socket.ended(1002);
  expect(client.status(session)).toBe("unavailable");
  expect(statuses.at(-1)).toEqual({ status: "unavailable", terminal: true });

  await advance(60_000);
  expect(requests).toHaveLength(1);
  client.close();
});

test("a server subscription.denied on the only granted hub closes the socket", async () => {
  const statuses: Array<{ status: string; terminal?: boolean }> = [];
  const { client, open, advance, sockets } = harness(
    async () => fakeGrant,
    0,
    (_hub, status, meta) => {
      statuses.push({ status, ...(meta?.terminal ? { terminal: true } : {}) });
    },
  );
  client.subscribe(session, () => {});
  const socket = await open();
  subscribed(socket);
  socket.message({
    v: 1,
    type: "subscription",
    hub: session,
    status: "denied",
  });
  expect(client.status(session)).toBe("denied");
  expect(statuses.at(-1)).toEqual({ status: "denied", terminal: true });
  expect(socket.closed).toBe(true);
  await advance(60_000);
  expect(sockets).toHaveLength(1);
  client.close();
});

test("offers token_delta capability and delivers ordered token deltas", async () => {
  const { client, open } = harness();
  const received: Array<{ delta_seq: number; text: string }> = [];
  client.subscribe(session, (event) => {
    if (event.type === "signal" && event.signal.type === "token_delta") {
      received.push({
        delta_seq: event.signal.delta_seq,
        text: event.signal.text,
      });
    }
  });
  const socket = await open(60_000, ["token_delta"]);
  expect(socket.frames[0]).toMatchObject({
    type: "connect",
    capabilities: expect.arrayContaining(["token_delta"]),
  });
  subscribed(socket);
  socket.message({
    v: 1,
    type: "token_delta",
    hub: session,
    connection_id: "m1",
    machine_id: "machine-1",
    seq: 1,
    ttl_ms: 15_000,
    run: 2,
    turn: "turn-1",
    message_id: "msg-1",
    delta_seq: 1,
    text: "Hel",
  });
  socket.message({
    v: 1,
    type: "token_delta",
    hub: session,
    connection_id: "m1",
    machine_id: "machine-1",
    seq: 2,
    ttl_ms: 15_000,
    run: 2,
    turn: "turn-1",
    message_id: "msg-1",
    delta_seq: 2,
    text: "lo",
  });
  expect(received).toEqual([
    { delta_seq: 1, text: "Hel" },
    { delta_seq: 2, text: "lo" },
  ]);
  client.close();
});

test("sends terminal signals once and never queues them while the hub is not ready", async () => {
  const pane = { kind: "terminal", id: "pane-1" } as const;
  const { client, open } = harness(undefined, 0, undefined, {
    capabilities: [...TERMINAL_CAPABILITIES],
  });
  const frames: number[] = [];
  client.subscribe(pane, (event) => {
    if (event.type === "signal" && event.signal.type === "terminal_frame")
      frames.push(event.signal.frame_seq);
  });
  const keystroke = {
    v: 1 as const,
    type: "terminal_input" as const,
    hub: pane,
    stream_id: "stream-1",
    input_seq: 1,
    data: "61",
  };
  expect(client.publish(keystroke)).toBe(false);
  const socket = await open(60_000, ["terminal_frame", "terminal_input"]);
  expect(socket.frames.filter(({ type }) => type === "terminal_input")).toEqual(
    [],
  );
  subscribed(socket, pane);
  expect(client.publish({ ...keystroke, input_seq: 2 })).toBe(true);
  socket.bufferedAmount = 1_000_000;
  expect(client.publish({ ...keystroke, input_seq: 3 })).toBe(false);
  expect(socket.closed).toBe(false);
  expect(
    socket.frames
      .filter(({ type }) => type === "terminal_input")
      .map((frame) => (frame as typeof keystroke).input_seq),
  ).toEqual([2]);
  socket.message({
    v: 1,
    type: "terminal_frame",
    hub: pane,
    connection_id: "m1",
    machine_id: "device-1",
    seq: 1,
    ttl_ms: 15_000,
    frame_seq: 4,
    screen: { text: "$", cols: 80, rows: 24, cursor_x: 1, cursor_y: 0 },
    error: null,
  });
  expect(frames).toEqual([4]);
  client.close();
});

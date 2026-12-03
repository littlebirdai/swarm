import { describe, expect, test } from "bun:test";
import { flush, setup } from "./call-session-harness";

describe("call session lifecycle races", () => {
  const expectFullyLeft = (t: ReturnType<typeof setup>) => {
    expect(t.controller.getSnapshot()).toMatchObject({
      phase: "idle",
      roomKey: null,
    });
    expect(t.controller.getRoom()).toBeNull();
    expect(t.heartbeatArmed()).toBe(false);
    expect(t.names()).not.toContain("heartbeat");
    for (const room of t.rooms) {
      expect(room.connected).toBe(false);
      expect(room.emit).toBeNull();
    }
  };

  test.each([
    ["mintAccessToken", []],
    ["startAudio", ["start", "stop"]],
    ["connect", ["start", "stop"]],
    ["setMicrophoneEnabled", ["start", "stop"]],
  ] as const)(
    "leave while join awaits %s ends idle with media released",
    async (step, audio) => {
      const t = setup();
      const held = t.hold(step);
      const joining = t.controller.join("room-a");
      await flush();
      expect(held.reached).toBe(true);
      const leaving = t.controller.leave();
      held.open();
      await Promise.all([joining, leaving]);
      await flush();
      expectFullyLeft(t);
      expect(t.audio).toEqual([...audio]);
      expect(t.calls.at(-1)).toEqual([
        "leaveRoom",
        { roomKey: "room-a", hangup: true },
      ]);
    },
  );

  test("leave while a room switch awaits the old room's disconnect", async () => {
    const t = setup();
    await t.controller.join("room-a");
    const held = t.hold("disconnect");
    const switching = t.controller.join("room-b");
    await flush();
    expect(held.reached).toBe(true);
    const leaving = t.controller.leave();
    expect(t.controller.getSnapshot()).toMatchObject({
      phase: "idle",
      roomKey: null,
    });
    held.open();
    await Promise.all([switching, leaving]);
    await flush();
    expectFullyLeft(t);
    expect(t.rooms).toHaveLength(1);
    expect(t.audio).toEqual(["start", "stop"]);
    expect(t.calls).not.toContainEqual([
      "joinRoom",
      { roomKey: "room-b", muted: true },
    ]);
  });

  test("a newer join wins over a room switch awaiting the old disconnect", async () => {
    const t = setup();
    await t.controller.join("room-a");
    const held = t.hold("disconnect");
    const toB = t.controller.join("room-b");
    await flush();
    expect(held.reached).toBe(true);
    const toC = t.controller.join("room-c");
    held.open();
    await Promise.all([toB, toC]);
    await flush();
    expect(t.controller.getSnapshot()).toMatchObject({
      phase: "connected",
      roomKey: "room-c",
    });
    expect(t.rooms).toHaveLength(2);
    expect(t.controller.getRoom()).toBe(t.rooms[1]);
    expect(t.rooms[0].connected).toBe(false);
    expect(t.rooms[1].connected).toBe(true);
    expect(t.audio).toEqual(["start", "stop", "start"]);
    expect(t.calls).not.toContainEqual([
      "joinRoom",
      { roomKey: "room-b", muted: true },
    ]);
  });

  test.each([
    [
      false,
      ["start", "stop", "start"],
      ["startAudio", "stopAudio", "startAudio", "connect:token:room-b"],
    ],
    [
      true,
      ["start", "stop"],
      ["startAudio", "stopAudio", "connect:token:room-b"],
    ],
  ] as const)(
    "a join with managed audio %p supersedes a join awaiting startAudio",
    async (audioManaged, audio, timeline) => {
      const t = setup();
      const held = t.hold("startAudio");
      const first = t.controller.join("room-a");
      await flush();
      expect(held.reached).toBe(true);
      const second = t.controller.join("room-b", { audioManaged });
      await flush();
      expect(t.rooms).toHaveLength(0);
      held.open();
      await Promise.all([first, second]);
      await flush();
      expect(t.controller.getSnapshot()).toMatchObject({
        phase: "connected",
        roomKey: "room-b",
      });
      expect(t.rooms).toHaveLength(1);
      expect(t.controller.getRoom()).toBe(t.rooms[0]);
      expect(t.rooms[0].connected).toBe(true);
      expect(t.audio).toEqual([...audio]);
      expect(t.timeline).toEqual([...timeline]);
    },
  );

  test("a managed-audio join waits for an in-flight teardown disconnect and stopAudio before connecting", async () => {
    const t = setup();
    await t.controller.join("room-a");
    const held = t.hold("disconnect");
    const leaving = t.controller.leave();
    await flush();
    expect(held.reached).toBe(true);
    const toC = t.controller.join("room-c", { audioManaged: true });
    await flush();
    expect(t.rooms).toHaveLength(1);
    held.open();
    await Promise.all([leaving, toC]);
    await flush();
    expect(t.controller.getSnapshot()).toMatchObject({
      phase: "connected",
      roomKey: "room-c",
    });
    expect(t.rooms).toHaveLength(2);
    expect(t.controller.getRoom()).toBe(t.rooms[1]);
    expect(t.rooms[1].connected).toBe(true);
    expect(t.timeline).toEqual([
      "startAudio",
      "connect:token:room-a",
      "stopAudio",
      "connect:token:room-c",
    ]);
  });

  test("leave cancels a queued join awaiting an in-flight startAudio without starting audio twice", async () => {
    const t = setup();
    const held = t.hold("startAudio");
    const first = t.controller.join("room-a");
    await flush();
    expect(held.reached).toBe(true);
    const second = t.controller.join("room-b");
    await flush();
    const leaving = t.controller.leave();
    held.open();
    await Promise.all([first, second, leaving]);
    await flush();
    expectFullyLeft(t);
    expect(t.rooms).toHaveLength(0);
    expect(t.audio).toEqual(["start", "stop"]);
  });

  test("a join waits for an in-flight managed-audio disconnect before connecting", async () => {
    const t = setup();
    await t.controller.join("room-a", { audioManaged: true });
    const held = t.hold("disconnect");
    const leaving = t.controller.leave();
    await flush();
    expect(held.reached).toBe(true);
    const toC = t.controller.join("room-c", { audioManaged: true });
    await flush();
    expect(t.rooms).toHaveLength(1);
    held.open();
    await Promise.all([leaving, toC]);
    await flush();
    expect(t.controller.getSnapshot()).toMatchObject({
      phase: "connected",
      roomKey: "room-c",
    });
    expect(t.rooms).toHaveLength(2);
    expect(t.controller.getRoom()).toBe(t.rooms[1]);
    expect(t.rooms[1].connected).toBe(true);
    expect(t.audio).toEqual([]);
  });

  test("a stale leave does not release the seat of a concurrent rejoin to the same room", async () => {
    const t = setup();
    await t.controller.join("room-a");
    const held = t.hold("disconnect");
    const leaving = t.controller.leave();
    await flush();
    expect(held.reached).toBe(true);
    const rejoin = t.controller.join("room-a");
    await flush();
    held.open();
    await Promise.all([leaving, rejoin]);
    await flush();
    expect(t.controller.getSnapshot()).toMatchObject({
      phase: "connected",
      roomKey: "room-a",
    });
    expect(t.controller.getRoom()).toBe(t.rooms[1]);
    expect(t.rooms[1].connected).toBe(true);
    expect(t.names()).not.toContain("leaveRoom");
    expect(t.audio).toEqual(["start", "stop", "start"]);
  });

  test.each([
    [false, ["start", "stop", "start"]],
    [true, ["start", "stop"]],
  ] as const)(
    "a join with managed audio %p supersedes a join awaiting connect",
    async (audioManaged, audio) => {
      const t = setup();
      const held = t.hold("connect");
      const first = t.controller.join("room-a");
      await flush();
      expect(held.reached).toBe(true);
      const stale = t.rooms[0];
      const staleEmit = stale.emit!;
      const second = t.controller.join("room-b", { audioManaged });
      held.open();
      await Promise.all([first, second]);
      await flush();
      expect(t.controller.getSnapshot()).toMatchObject({
        phase: "connected",
        roomKey: "room-b",
      });
      expect(t.controller.getRoom()).toBe(t.rooms[1]);
      expect(stale.connected).toBe(false);
      expect(stale.emit).toBeNull();
      expect(t.audio).toEqual([...audio]);
      staleEmit({ type: "disconnected" });
      staleEmit({ type: "connection", state: "reconnecting" });
      await flush();
      expect(t.controller.getSnapshot()).toMatchObject({
        phase: "connected",
        roomKey: "room-b",
      });
    },
  );

  test("a stale room's failed seat retake does not drop the new room", async () => {
    const t = setup({ heartbeat: async () => ({ ok: false }) });
    await t.controller.join("room-a");
    const retake = t.hold("joinRoom");
    await t.beat();
    expect(retake.reached).toBe(true);
    await t.controller.join("room-b");
    retake.fail(new Error("forbidden"));
    await flush();
    expect(t.controller.getSnapshot()).toMatchObject({
      phase: "connected",
      roomKey: "room-b",
    });
    expect(t.names()).not.toContain("leaveRoom");
  });

  test("a failed join does not release the seat of a retry to the same room", async () => {
    const t = setup();
    const connect = t.hold("connect");
    const first = t.controller.join("room-a");
    await flush();
    expect(connect.reached).toBe(true);
    const disconnect = t.hold("disconnect");
    connect.fail(new Error("sfu down"));
    await flush();
    expect(disconnect.reached).toBe(true);
    const retry = t.controller.join("room-a");
    await flush();
    disconnect.open();
    await Promise.all([first, retry]);
    await flush();
    expect(t.controller.getSnapshot()).toMatchObject({
      phase: "connected",
      roomKey: "room-a",
      error: null,
    });
    expect(t.names()).not.toContain("leaveRoom");
    expect(t.audio).toEqual(["start", "stop", "start"]);
  });

  test("a connected event during connect does not skip the mic and heartbeat", async () => {
    const t = setup();
    const connect = t.hold("connect");
    const mic = t.hold("setMicrophoneEnabled");
    const joining = t.controller.join("room-a");
    await flush();
    t.rooms[0].emit!({ type: "connection", state: "connected" });
    expect(t.controller.getSnapshot().phase).toBe("connecting");
    connect.open();
    await flush();
    expect(mic.reached).toBe(true);
    expect(t.controller.getSnapshot().phase).toBe("connecting");
    expect(t.heartbeatArmed()).toBe(false);
    mic.open();
    await joining;
    expect(t.controller.getSnapshot().phase).toBe("connected");
    expect(t.heartbeatArmed()).toBe(true);
  });

  test("setMuted settling after leave leaves the idle snapshot alone", async () => {
    const t = setup({ micError: true });
    await t.controller.join("room-a");
    const mic = t.hold("setMicrophoneEnabled");
    const muting = t.controller.setMuted(false);
    await flush();
    expect(mic.reached).toBe(true);
    await t.controller.leave();
    const before = t.controller.getSnapshot();
    mic.open();
    await muting;
    expect(t.controller.getSnapshot()).toBe(before);
    expect(before).toMatchObject({ pending: null, error: null });
    expect(t.names()).not.toContain("heartbeat");
  });

  test("setCamera settling after a room switch leaves the new room alone", async () => {
    const t = setup();
    await t.controller.join("room-a");
    const camera = t.hold("setCameraEnabled");
    const turningOn = t.controller.setCamera(true);
    await flush();
    expect(camera.reached).toBe(true);
    await t.controller.join("room-b");
    camera.open();
    await turningOn;
    expect(t.controller.getSnapshot()).toMatchObject({
      roomKey: "room-b",
      cameraOn: false,
      pending: null,
    });
    expect(t.names()).not.toContain("heartbeat");
  });
});

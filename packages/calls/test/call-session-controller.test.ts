import { describe, expect, test } from "bun:test";
import {
  isCallSessionActive,
  projectParticipants,
} from "../src/call-session-controller";
import { flush, setup } from "./call-session-harness";

describe("createCallSessionController", () => {
  test("joins a room through the control plane and the media adapter", async () => {
    const t = setup();
    await t.controller.join("room-a");
    const snap = t.controller.getSnapshot();
    expect(snap.phase).toBe("connected");
    expect(snap.roomKey).toBe("room-a");
    expect(snap.speakerOn).toBe(true);
    expect(t.names()).toEqual(["joinRoom", "mintAccessToken"]);
    expect(t.rooms[0].connected).toBe(true);
    expect(t.audio).toEqual(["start"]);
    expect(t.controller.getRoom()).toBe(t.rooms[0]);
    expect(snap.participants.map((p) => p.identity)).toEqual(["me"]);
    expect(t.heartbeatArmed()).toBe(true);
    expect(t.tickMs()).toBe(15_000);
  });

  test("a second join to the same room is a no-op", async () => {
    const t = setup();
    await t.controller.join("room-a");
    await t.controller.join("room-a");
    expect(t.rooms).toHaveLength(1);
    expect(t.names().filter((n) => n === "joinRoom")).toHaveLength(1);
  });

  test("joins with the requested mic state and skips managed audio", async () => {
    const t = setup();
    await t.controller.join("room-a", { muted: false, audioManaged: true });
    expect(t.controller.getSnapshot().muted).toBe(false);
    expect(t.calls[0]).toEqual([
      "joinRoom",
      { roomKey: "room-a", muted: false },
    ]);
    expect(t.audio).toEqual([]);
    await t.controller.leave();
    expect(t.audio).toEqual([]);
  });

  test("reports an unavailable media plane without calling the server", async () => {
    const t = setup({ unavailable: "update the app" });
    await t.controller.join("room-a");
    expect(t.controller.getSnapshot()).toMatchObject({
      phase: "error",
      roomKey: "room-a",
      error: "update the app",
    });
    expect(t.calls).toEqual([]);
  });

  test("heartbeats the current flags while connected", async () => {
    const t = setup();
    await t.controller.join("room-a");
    await t.beat();
    expect(t.calls.at(-1)).toEqual([
      "heartbeat",
      { roomKey: "room-a", muted: true, camera: false, sharing: false },
    ]);
  });

  test("retakes a swept seat when the heartbeat answers not ok", async () => {
    const t = setup({ heartbeat: async () => ({ ok: false }) });
    await t.controller.join("room-a");
    await t.beat();
    expect(t.names().slice(-2)).toEqual(["heartbeat", "joinRoom"]);
    expect(t.controller.getSnapshot().phase).toBe("connected");
  });

  test("falls out of the call when the seat cannot be retaken", async () => {
    let joins = 0;
    const t = setup({
      heartbeat: async () => ({ ok: false }),
      joinRoom: async () => {
        if (++joins > 1) throw new Error("forbidden");
        return null;
      },
    });
    await t.controller.join("room-a");
    await t.beat();
    expect(t.controller.getSnapshot().phase).toBe("idle");
    expect(t.calls.at(-1)).toEqual(["leaveRoom", { roomKey: "room-a" }]);
    expect(t.heartbeatArmed()).toBe(false);
  });

  test("projects participants as they join, mute, speak and leave", async () => {
    const t = setup();
    await t.controller.join("room-a");
    const room = t.rooms[0];
    room.remotes.push({
      identity: "ana",
      name: "Ana",
      metadata: JSON.stringify({ image: "https://img/ana" }),
      tracks: {
        microphone: { isMuted: false, isSubscribed: true, track: {} },
        camera: { isMuted: false, isSubscribed: true, track: {} },
      },
    });
    room.emit!({ type: "participants" });
    expect(t.controller.getSnapshot().participants[1]).toEqual({
      identity: "ana",
      name: "Ana",
      image: "https://img/ana",
      isLocal: false,
      micMuted: false,
      hasCamera: true,
      hasScreen: false,
    });

    room.remotes[0].tracks.microphone!.isMuted = true;
    room.emit!({ type: "participants" });
    expect(t.controller.getSnapshot().participants[1].micMuted).toBe(true);

    room.emit!({ type: "speakers", identities: ["ana"] });
    expect(t.controller.getSnapshot().speaking).toEqual(["ana"]);

    room.remotes.length = 0;
    room.emit!({ type: "participants" });
    expect(
      t.controller.getSnapshot().participants.map((p) => p.identity),
    ).toEqual(["me"]);
  });

  test("moves through reconnecting and back to connected", async () => {
    const t = setup();
    await t.controller.join("room-a");
    const room = t.rooms[0];
    room.emit!({ type: "connection", state: "reconnecting" });
    expect(t.controller.getSnapshot().phase).toBe("reconnecting");
    expect(isCallSessionActive("reconnecting")).toBe(true);
    await t.controller.join("room-a");
    expect(t.rooms).toHaveLength(1);
    room.emit!({ type: "connection", state: "connected" });
    expect(t.controller.getSnapshot().phase).toBe("connected");
  });

  test("a room that disconnects leaves without hanging up", async () => {
    const t = setup();
    await t.controller.join("room-a");
    t.rooms[0].emit!({ type: "disconnected" });
    await flush();
    expect(t.controller.getSnapshot().phase).toBe("idle");
    expect(t.calls.at(-1)).toEqual(["leaveRoom", { roomKey: "room-a" }]);
  });

  test("leave resets the snapshot, tears down media and hangs up", async () => {
    const t = setup();
    await t.controller.join("room-a");
    t.controller.update({ speakerOn: false });
    await t.controller.leave();
    expect(t.controller.getSnapshot()).toMatchObject({
      phase: "idle",
      roomKey: null,
      participants: [],
      speakerOn: true,
    });
    expect(t.rooms[0].disconnects).toBe(1);
    expect(t.audio).toEqual(["start", "stop"]);
    expect(t.calls.at(-1)).toEqual([
      "leaveRoom",
      { roomKey: "room-a", hangup: true },
    ]);
    expect(t.heartbeatArmed()).toBe(false);
    expect(t.controller.getRoom()).toBeNull();
  });

  test("a failed connect shows the error and releases the seat", async () => {
    const t = setup({ connectError: new Error("sfu down") });
    await t.controller.join("room-a");
    expect(t.controller.getSnapshot()).toMatchObject({
      phase: "error",
      error: "join failed: sfu down",
    });
    expect(t.calls.at(-1)).toEqual(["leaveRoom", { roomKey: "room-a" }]);
    expect(t.controller.getRoom()).toBeNull();
  });

  test("setMuted turns the mic on and pushes the flags", async () => {
    const t = setup();
    await t.controller.join("room-a");
    await t.controller.setMuted(false);
    expect(t.controller.getSnapshot()).toMatchObject({
      muted: false,
      pending: null,
    });
    expect(t.calls.at(-1)).toEqual([
      "heartbeat",
      { roomKey: "room-a", muted: false, camera: false, sharing: false },
    ]);
  });

  test("a refused mic stays muted with an error", async () => {
    const t = setup({ micError: true });
    await t.controller.join("room-a");
    await t.controller.setMuted(false);
    expect(t.controller.getSnapshot()).toMatchObject({
      muted: true,
      pending: null,
      error: "mic denied",
    });
  });

  test("setCamera reports a camera that never went live", async () => {
    const t = setup({ cameraLive: false });
    await t.controller.join("room-a");
    await t.controller.setCamera(true);
    expect(t.controller.getSnapshot()).toMatchObject({
      cameraOn: false,
      error: "camera denied",
    });
  });

  test("setCamera shows the local camera in the roster", async () => {
    const t = setup();
    await t.controller.join("room-a");
    await t.controller.setCamera(true);
    const snap = t.controller.getSnapshot();
    expect(snap.cameraOn).toBe(true);
    expect(snap.participants[0].hasCamera).toBe(true);
  });

  test("notifies subscribers and stops after unsubscribe", async () => {
    const t = setup();
    const before = t.controller.getSnapshot();
    let seen = 0;
    const off = t.controller.subscribe(() => seen++);
    t.controller.update({ speakerOn: false });
    expect(seen).toBe(1);
    expect(t.controller.getSnapshot()).not.toBe(before);
    off();
    t.controller.update({ speakerOn: true });
    expect(seen).toBe(1);
    expect(t.notifications.count).toBe(2);
  });

  test("getSnapshot is stable between updates", () => {
    const t = setup();
    expect(t.controller.getSnapshot()).toBe(t.controller.getSnapshot());
  });
});

describe("projectParticipants", () => {
  test("drops room machinery and reads a remote's tracks only when subscribed", () => {
    const view = projectParticipants([
      {
        identity: "egress",
        kind: 2,
        isLocal: false,
        publication: () => undefined,
      },
      {
        identity: "bo",
        isLocal: false,
        metadata: "not json",
        publication: (source) =>
          source === "screen_share"
            ? { isMuted: false, isSubscribed: false, track: {} }
            : undefined,
      },
    ]);
    expect(view).toEqual([
      {
        identity: "bo",
        name: "bo",
        image: undefined,
        isLocal: false,
        micMuted: true,
        hasCamera: false,
        hasScreen: false,
      },
    ]);
  });
});

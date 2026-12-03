import { describe, expect, test } from "bun:test";
import {
  createCallSessionController,
  isCallSessionActive,
  projectParticipants,
  type CallControlPlane,
  type CallHeartbeatAnswer,
  type CallMediaAdapter,
  type CallParticipantLike,
  type CallRoomEvent,
  type CallTrackPublicationLike,
  type CallTrackSource,
} from "../src/call-session-controller";

type FakeParticipant = {
  identity: string;
  name?: string;
  metadata?: string;
  kind?: number;
  tracks: Partial<Record<CallTrackSource, CallTrackPublicationLike>>;
};

class FakeRoom {
  emit: ((event: CallRoomEvent) => void) | null = null;
  local: FakeParticipant = { identity: "me", name: "Me", tracks: {} };
  remotes: FakeParticipant[] = [];
  connected = false;
  disconnects = 0;
  connectGate: Promise<void> = Promise.resolve();
  connectError: Error | null = null;
  async connect() {
    await this.connectGate;
    if (this.connectError) throw this.connectError;
    this.connected = true;
  }
  async disconnect() {
    this.connected = false;
    this.disconnects++;
  }
  removeAllListeners() {
    this.emit = null;
  }
}

function setup(
  opts: {
    unavailable?: string;
    heartbeat?: () => Promise<CallHeartbeatAnswer>;
    joinRoom?: () => Promise<unknown>;
    micError?: boolean;
    cameraLive?: boolean;
    connectError?: Error;
  } = {},
) {
  const calls: Array<[string, unknown]> = [];
  const rooms: FakeRoom[] = [];
  let tick: (() => void) | null = null;
  let tickMs = 0;
  const audio: string[] = [];
  const control: CallControlPlane = {
    joinRoom: async (args) => {
      calls.push(["joinRoom", args]);
      return opts.joinRoom ? opts.joinRoom() : null;
    },
    mintAccessToken: async (roomKey) => {
      calls.push(["mintAccessToken", roomKey]);
      return { url: "wss://sfu", token: `token:${roomKey}` };
    },
    heartbeat: async (args) => {
      calls.push(["heartbeat", args]);
      return opts.heartbeat ? opts.heartbeat() : { ok: true };
    },
    leaveRoom: async (args) => {
      calls.push(["leaveRoom", args]);
      return null;
    },
  };
  const toLike = (room: FakeRoom, p: FakeParticipant): CallParticipantLike => ({
    identity: p.identity,
    name: p.name,
    metadata: p.metadata,
    kind: p.kind,
    isLocal: p === room.local,
    publication: (source) => p.tracks[source],
  });
  const media: CallMediaAdapter<FakeRoom> = {
    unavailableReason: () => opts.unavailable ?? null,
    createRoom: () => {
      const room = new FakeRoom();
      room.connectError = opts.connectError ?? null;
      rooms.push(room);
      return room;
    },
    listen: (room, emit) => {
      room.emit = emit;
    },
    participants: (room) =>
      [room.local, ...room.remotes].map((p) => toLike(room, p)),
    setMicrophoneEnabled: async (room, on) => {
      if (opts.micError && on) throw new Error("NotAllowedError");
      room.local.tracks.microphone = { isMuted: !on, track: {} };
    },
    setCameraEnabled: async (room, on) => {
      const live = on && opts.cameraLive !== false;
      room.local.tracks.camera = live
        ? { isMuted: false, track: {} }
        : undefined;
      return live;
    },
    startAudio: async () => {
      audio.push("start");
    },
    stopAudio: async () => {
      audio.push("stop");
    },
  };
  const controller = createCallSessionController({
    media,
    control,
    heartbeatMs: 15_000,
    extra: { speakerOn: true },
    messages: {
      micDenied: "mic denied",
      cameraDenied: "camera denied",
      joinFailed: (err) => `join failed: ${(err as Error).message}`,
    },
    timers: {
      setInterval: (fn, ms) => {
        tick = fn;
        tickMs = ms;
        return 1;
      },
      clearInterval: () => {
        tick = null;
      },
    },
  });
  const notifications = { count: 0 };
  controller.subscribe(() => notifications.count++);
  return {
    controller,
    calls,
    rooms,
    audio,
    notifications,
    names: () => calls.map(([name]) => name),
    beat: async () => {
      tick?.();
      await flush();
    },
    heartbeatArmed: () => tick !== null,
    tickMs: () => tickMs,
  };
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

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

  test("a join superseded by another join abandons its room", async () => {
    const t = setup();
    let open!: () => void;
    const first = t.controller.join("room-a");
    await flush();
    t.rooms[0].connectGate = new Promise((resolve) => (open = resolve));
    const second = t.controller.join("room-b");
    open();
    await Promise.all([first, second]);
    expect(t.controller.getSnapshot()).toMatchObject({
      phase: "connected",
      roomKey: "room-b",
    });
    expect(t.controller.getRoom()).toBe(t.rooms.at(-1)!);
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

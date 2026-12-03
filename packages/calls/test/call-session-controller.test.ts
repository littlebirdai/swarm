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

type Step =
  | "joinRoom"
  | "mintAccessToken"
  | "startAudio"
  | "connect"
  | "setMicrophoneEnabled"
  | "setCameraEnabled"
  | "disconnect";

type Hold = {
  reached: boolean;
  open(): void;
  fail(err: Error): void;
  wait: Promise<void>;
};

class FakeRoom {
  emit: ((event: CallRoomEvent) => void) | null = null;
  local: FakeParticipant = { identity: "me", name: "Me", tracks: {} };
  remotes: FakeParticipant[] = [];
  connected = false;
  disconnects = 0;
  connectError: Error | null = null;
  constructor(
    private readonly pass: (step: Step) => Promise<void>,
    private readonly onConnect: (token: string) => void,
  ) {}
  async connect(_url: string, token: string) {
    await this.pass("connect");
    if (this.connectError) throw this.connectError;
    this.connected = true;
    this.onConnect(token);
  }
  async disconnect() {
    this.connected = false;
    this.disconnects++;
    await this.pass("disconnect");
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
  const timeline: string[] = [];
  const holds = new Map<Step, Hold>();
  const pass = async (step: Step) => {
    const held = holds.get(step);
    if (!held) return;
    holds.delete(step);
    held.reached = true;
    await held.wait;
  };
  const hold = (step: Step): Hold => {
    let open!: () => void;
    let fail!: (err: Error) => void;
    const wait = new Promise<void>((resolve, reject) => {
      open = resolve;
      fail = reject;
    });
    const held: Hold = { reached: false, open, fail, wait };
    holds.set(step, held);
    return held;
  };
  const control: CallControlPlane = {
    joinRoom: async (args) => {
      calls.push(["joinRoom", args]);
      await pass("joinRoom");
      return opts.joinRoom ? opts.joinRoom() : null;
    },
    mintAccessToken: async (roomKey) => {
      calls.push(["mintAccessToken", roomKey]);
      await pass("mintAccessToken");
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
      const room = new FakeRoom(pass, (token) =>
        timeline.push(`connect:${token}`),
      );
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
      await pass("setMicrophoneEnabled");
      if (opts.micError && on) throw new Error("NotAllowedError");
      room.local.tracks.microphone = { isMuted: !on, track: {} };
    },
    setCameraEnabled: async (room, on) => {
      await pass("setCameraEnabled");
      const live = on && opts.cameraLive !== false;
      room.local.tracks.camera = live
        ? { isMuted: false, track: {} }
        : undefined;
      return live;
    },
    startAudio: async () => {
      audio.push("start");
      timeline.push("startAudio");
      await pass("startAudio");
    },
    stopAudio: async () => {
      audio.push("stop");
      timeline.push("stopAudio");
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
    timeline,
    notifications,
    hold,
    names: () => calls.map(([name]) => name),
    beat: async () => {
      tick?.();
      await flush();
    },
    heartbeatArmed: () => tick !== null,
    tickMs: () => tickMs,
  };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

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

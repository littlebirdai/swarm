import {
  createCallSessionController,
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

export function setup(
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

export const flush = () =>
  new Promise<void>((resolve) => setTimeout(resolve, 0));

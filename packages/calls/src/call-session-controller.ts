import { isRoomMachineryKind } from "./callGuests";

export type CallSessionPhase =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "error";

export type CallTrackSource = "microphone" | "camera" | "screen_share";

export type CallParticipantView = {
  identity: string;
  name: string;
  image?: string;
  isLocal: boolean;
  micMuted: boolean;
  hasCamera: boolean;
  hasScreen: boolean;
};

export type CallSessionSnapshot = {
  phase: CallSessionPhase;
  roomKey: string | null;
  muted: boolean;
  cameraOn: boolean;
  speaking: string[];
  error: string | null;
  pending: "mic" | "camera" | null;
  participants: CallParticipantView[];
};

export type CallTrackPublicationLike = {
  isMuted: boolean;
  isSubscribed?: boolean;
  track?: unknown;
};

export type CallParticipantLike = {
  identity: string;
  name?: string;
  metadata?: string;
  kind?: number;
  isLocal: boolean;
  publication(source: CallTrackSource): CallTrackPublicationLike | undefined;
};

export interface LiveKitRoomLike {
  connect(url: string, token: string): Promise<unknown>;
  disconnect(): Promise<unknown>;
  removeAllListeners(): unknown;
}

export type CallRoomEvent =
  | { type: "participants" }
  | { type: "speakers"; identities: string[] }
  | { type: "connection"; state: "connected" | "reconnecting" | "other" }
  | { type: "disconnected" };

export interface CallMediaAdapter<R extends LiveKitRoomLike> {
  unavailableReason(): string | null;
  createRoom(): R;
  listen(room: R, emit: (event: CallRoomEvent) => void): void;
  participants(room: R): CallParticipantLike[];
  setMicrophoneEnabled(room: R, on: boolean): Promise<void>;
  setCameraEnabled(room: R, on: boolean): Promise<boolean>;
  startAudio?(): Promise<void>;
  stopAudio?(): Promise<void>;
  afterConnect?(room: R): void;
}

export type CallHeartbeatAnswer = { ok?: boolean } | null | undefined | void;

export interface CallControlPlane {
  joinRoom(args: { roomKey: string; muted: boolean }): Promise<unknown>;
  mintAccessToken(roomKey: string): Promise<{ url: string; token: string }>;
  heartbeat(args: {
    roomKey: string;
    muted: boolean;
    camera: boolean;
    sharing: boolean;
  }): Promise<CallHeartbeatAnswer>;
  leaveRoom(args: { roomKey: string; hangup?: boolean }): Promise<unknown>;
}

export type CallSessionMessages = {
  micDenied: string;
  cameraDenied: string;
  joinFailed(err: unknown): string;
};

export type CallSessionTimers = {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
};

export type CallSessionControllerDeps<
  R extends LiveKitRoomLike,
  E extends object,
> = {
  media: CallMediaAdapter<R>;
  control: CallControlPlane;
  heartbeatMs: number;
  messages: CallSessionMessages;
  extra: E;
  timers?: CallSessionTimers;
};

export type CallJoinOptions = {
  muted?: boolean;
  audioManaged?: boolean;
};

export interface CallSessionController<
  R extends LiveKitRoomLike,
  E extends object,
> {
  getSnapshot(): CallSessionSnapshot & E;
  subscribe(listener: () => void): () => void;
  update(patch: Partial<CallSessionSnapshot & E>): void;
  getRoom(): R | null;
  join(roomKey: string, opts?: CallJoinOptions): Promise<void>;
  leave(opts?: { hangup?: boolean }): Promise<void>;
  setMuted(muted: boolean): Promise<void>;
  setCamera(on: boolean): Promise<void>;
  pushFlags(): void;
}

export const CALL_SESSION_IDLE: CallSessionSnapshot = {
  phase: "idle",
  roomKey: null,
  muted: true,
  cameraOn: false,
  speaking: [],
  error: null,
  pending: null,
  participants: [],
};

export function isCallSessionActive(phase: CallSessionPhase): boolean {
  return (
    phase === "connecting" || phase === "connected" || phase === "reconnecting"
  );
}

export function participantImage(metadata?: string): string | undefined {
  if (!metadata) return undefined;
  try {
    const parsed = JSON.parse(metadata);
    return typeof parsed?.image === "string" ? parsed.image : undefined;
  } catch {
    return undefined;
  }
}

export function projectParticipants(
  participants: CallParticipantLike[],
): CallParticipantView[] {
  return participants
    .filter((p) => !isRoomMachineryKind(p.kind))
    .map((p) => {
      const mic = p.publication("microphone");
      const cam = p.publication("camera");
      const screen = p.publication("screen_share");
      const live = (pub: CallTrackPublicationLike | undefined) =>
        !!pub && (p.isLocal || !!pub.isSubscribed) && !!pub.track;
      return {
        identity: p.identity,
        name: p.name || p.identity,
        image: participantImage(p.metadata),
        isLocal: p.isLocal,
        micMuted: mic ? mic.isMuted : true,
        hasCamera: live(cam) && !cam!.isMuted,
        hasScreen: live(screen),
      };
    });
}

const globalTimers: CallSessionTimers = {
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) =>
    clearInterval(handle as ReturnType<typeof setInterval>),
};

export function createCallSessionController<
  R extends LiveKitRoomLike,
  E extends object = {},
>(deps: CallSessionControllerDeps<R, E>): CallSessionController<R, E> {
  const { media, control, messages } = deps;
  const timers = deps.timers ?? globalTimers;
  const idle = { ...CALL_SESSION_IDLE, ...deps.extra } as CallSessionSnapshot &
    E;

  let snap = idle;
  const listeners = new Set<() => void>();
  let room: R | null = null;
  let roomKeyOfRoom: string | null = null;
  let audioManaged = false;
  let heartbeat: unknown = null;
  let generation = 0;

  const update = (patch: Partial<CallSessionSnapshot & E>) => {
    snap = { ...snap, ...patch };
    for (const listener of listeners) listener();
  };
  const set = (patch: Partial<CallSessionSnapshot>) =>
    update(patch as Partial<CallSessionSnapshot & E>);

  const rebuildParticipants = () => {
    set({
      participants: room ? projectParticipants(media.participants(room)) : [],
    });
  };

  const stopHeartbeat = () => {
    if (heartbeat !== null) timers.clearInterval(heartbeat);
    heartbeat = null;
  };

  const flags = (roomKey: string) => ({
    roomKey,
    muted: snap.muted,
    camera: snap.cameraOn,
    sharing: false,
  });

  const startHeartbeat = (roomKey: string) => {
    stopHeartbeat();
    heartbeat = timers.setInterval(() => {
      if (snap.roomKey !== roomKey) return;
      control
        .heartbeat(flags(roomKey))
        .then((answer) => {
          if (
            answer?.ok === false &&
            snap.roomKey === roomKey &&
            snap.phase === "connected"
          ) {
            control
              .joinRoom({ roomKey, muted: snap.muted })
              .catch(() => void leave({ hangup: false }));
          }
        })
        .catch(() => {});
    }, deps.heartbeatMs);
  };

  const teardown = async (): Promise<number> => {
    stopHeartbeat();
    const gen = ++generation;
    if (room) {
      const old = room;
      room = null;
      old.removeAllListeners();
      try {
        await old.disconnect();
      } catch {}
    }
    roomKeyOfRoom = null;
    if (gen === generation && !audioManaged) {
      try {
        await media.stopAudio?.();
      } catch {}
    }
    audioManaged = false;
    return gen;
  };

  const alreadyJoining = (roomKey: string) =>
    snap.roomKey === roomKey &&
    roomKeyOfRoom === roomKey &&
    (snap.phase === "connected" ||
      ((snap.phase === "connecting" || snap.phase === "reconnecting") &&
        room !== null));

  const onRoomEvent = (roomKey: string) => (event: CallRoomEvent) => {
    if (event.type === "participants") {
      rebuildParticipants();
      return;
    }
    if (event.type === "speakers") {
      set({ speaking: event.identities });
      return;
    }
    if (snap.roomKey !== roomKey) return;
    if (event.type === "disconnected") {
      void leave({ hangup: false });
      return;
    }
    if (event.state === "connected" && snap.phase !== "connected") {
      set({ phase: "connected" });
    } else if (event.state === "reconnecting") {
      set({ phase: "reconnecting" });
    }
  };

  const join = async (
    roomKey: string,
    opts: CallJoinOptions = {},
  ): Promise<void> => {
    if (alreadyJoining(roomKey)) return;
    const unavailable = media.unavailableReason();
    if (unavailable) {
      set({ phase: "error", roomKey, error: unavailable });
      return;
    }
    if (room) await teardown();
    const gen = ++generation;
    const superseded = (r?: R) => {
      if (gen === generation) return false;
      if (r && r !== room) void r.disconnect().catch(() => {});
      return true;
    };
    set({
      phase: "connecting",
      roomKey,
      error: null,
      speaking: [],
      cameraOn: false,
      participants: [],
      ...(opts.muted !== undefined ? { muted: opts.muted } : {}),
    });
    try {
      await control.joinRoom({ roomKey, muted: snap.muted });
      if (superseded()) return;
      const { url, token } = await control.mintAccessToken(roomKey);
      if (superseded()) return;
      if (!opts.audioManaged && media.startAudio) {
        await media.startAudio();
        if (superseded()) return;
      }
      audioManaged = !!opts.audioManaged;
      const r = media.createRoom();
      room = r;
      roomKeyOfRoom = roomKey;
      media.listen(r, onRoomEvent(roomKey));
      await r.connect(url, token);
      if (superseded(r)) return;
      media.afterConnect?.(r);
      await media.setMicrophoneEnabled(r, !snap.muted);
      if (superseded(r)) return;
      set({ phase: "connected" });
      startHeartbeat(roomKey);
      rebuildParticipants();
    } catch (err) {
      if (gen !== generation) return;
      const tornGen = await teardown();
      if (tornGen === generation) {
        set({
          phase: "error",
          error: messages.joinFailed(err),
        });
      }
      control.leaveRoom({ roomKey }).catch(() => {});
    }
  };

  const leave = async (opts?: { hangup?: boolean }): Promise<void> => {
    const hangup = opts?.hangup !== false;
    const roomKey = roomKeyOfRoom ?? snap.roomKey;
    update({ ...idle });
    await teardown();
    if (roomKey) {
      await control
        .leaveRoom({ roomKey, ...(hangup ? { hangup: true } : {}) })
        .catch(() => {});
    }
  };

  const pushFlags = () => {
    if (!snap.roomKey) return;
    control.heartbeat(flags(snap.roomKey)).catch(() => {});
  };

  const setMuted = async (muted: boolean): Promise<void> => {
    set({ muted, pending: room && !muted ? "mic" : null });
    if (room) {
      try {
        await media.setMicrophoneEnabled(room, !muted);
        set({ pending: null });
      } catch {
        set({
          muted: true,
          pending: null,
          error: messages.micDenied,
        });
        return;
      }
    }
    pushFlags();
  };

  const setCamera = async (on: boolean): Promise<void> => {
    set({ cameraOn: on, pending: room && on ? "camera" : null });
    if (room) {
      try {
        const live = (await media.setCameraEnabled(room, on)) && on;
        set({
          cameraOn: live,
          pending: null,
          ...(on && !live ? { error: messages.cameraDenied } : {}),
        });
      } catch {
        set({
          cameraOn: false,
          pending: null,
          error: messages.cameraDenied,
        });
        return;
      }
      rebuildParticipants();
    }
    pushFlags();
  };

  return {
    getSnapshot: () => snap,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    update,
    getRoom: () => room,
    join,
    leave,
    setMuted,
    setCamera,
    pushFlags,
  };
}

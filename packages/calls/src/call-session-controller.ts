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
  let audioOwner: number | null = null;
  let audioQueue: Promise<void> = Promise.resolve();
  let disconnectQueue: Promise<void> = Promise.resolve();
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

  const runAudio = (step: () => Promise<void> | undefined): Promise<void> => {
    const run = audioQueue.then(step);
    audioQueue = run.catch(() => {});
    return run;
  };

  const releaseAudio = (after?: Promise<unknown>): Promise<void> => {
    if (audioOwner === null) return Promise.resolve();
    audioOwner = null;
    return runAudio(async () => {
      await after;
      await media.stopAudio?.();
    }).catch(() => {});
  };

  const disconnectRoom = (r: R): Promise<void> => {
    r.removeAllListeners();
    const pending = (async () => {
      try {
        await r.disconnect();
      } catch {}
    })();
    const tracked = Promise.all([disconnectQueue, pending]).then(() => {});
    disconnectQueue = tracked;
    return pending;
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
    const gen = generation;
    heartbeat = timers.setInterval(() => {
      if (snap.roomKey !== roomKey) return;
      control
        .heartbeat(flags(roomKey))
        .then((answer) => {
          if (
            answer?.ok === false &&
            gen === generation &&
            snap.roomKey === roomKey &&
            snap.phase === "connected"
          ) {
            control.joinRoom({ roomKey, muted: snap.muted }).catch(() => {
              if (gen === generation && snap.roomKey === roomKey) {
                void leave({ hangup: false });
              }
            });
          }
        })
        .catch(() => {});
    }, deps.heartbeatMs);
  };

  const teardown = async (): Promise<void> => {
    stopHeartbeat();
    const old = room;
    room = null;
    roomKeyOfRoom = null;
    const disconnected = old ? disconnectRoom(old) : disconnectQueue;
    const released = releaseAudio(disconnected);
    await Promise.all([disconnectQueue, released, audioQueue]);
  };

  const alreadyJoining = (roomKey: string) =>
    snap.roomKey === roomKey &&
    roomKeyOfRoom === roomKey &&
    (snap.phase === "connected" ||
      ((snap.phase === "connecting" || snap.phase === "reconnecting") &&
        room !== null));

  const onRoomEvent = (r: R, roomKey: string) => (event: CallRoomEvent) => {
    if (room !== r || snap.roomKey !== roomKey) return;
    if (event.type === "participants") {
      rebuildParticipants();
      return;
    }
    if (event.type === "speakers") {
      set({ speaking: event.identities });
      return;
    }
    if (event.type === "disconnected") {
      void leave({ hangup: false });
      return;
    }
    if (event.state === "connected" && snap.phase === "reconnecting") {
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
    const gen = ++generation;
    const superseded = (r?: R) => {
      if (gen === generation) return false;
      if (r && r !== room) void disconnectRoom(r);
      if (audioOwner === gen) void releaseAudio();
      return true;
    };
    stopHeartbeat();
    set({
      phase: "connecting",
      roomKey,
      error: null,
      pending: null,
      speaking: [],
      cameraOn: false,
      participants: [],
      ...(opts.muted !== undefined ? { muted: opts.muted } : {}),
    });
    await teardown();
    if (superseded()) return;
    try {
      await control.joinRoom({ roomKey, muted: snap.muted });
      if (superseded()) return;
      const { url, token } = await control.mintAccessToken(roomKey);
      if (superseded()) return;
      const startAudio = media.startAudio;
      if (!opts.audioManaged && startAudio) {
        await runAudio(() => {
          if (gen !== generation) return;
          audioOwner = gen;
          return startAudio();
        });
        if (superseded()) return;
      }
      const r = media.createRoom();
      room = r;
      roomKeyOfRoom = roomKey;
      media.listen(r, onRoomEvent(r, roomKey));
      await r.connect(url, token);
      if (superseded(r)) return;
      media.afterConnect?.(r);
      await media.setMicrophoneEnabled(r, !snap.muted);
      if (superseded(r)) return;
      set({ phase: "connected" });
      startHeartbeat(roomKey);
      rebuildParticipants();
    } catch (err) {
      if (superseded()) return;
      await teardown();
      if (gen === generation) {
        set({
          phase: "error",
          error: messages.joinFailed(err),
        });
      }
      if (gen === generation || snap.roomKey !== roomKey) {
        control.leaveRoom({ roomKey }).catch(() => {});
      }
    }
  };

  const leave = async (opts?: { hangup?: boolean }): Promise<void> => {
    const hangup = opts?.hangup !== false;
    const roomKey = roomKeyOfRoom ?? snap.roomKey;
    const gen = ++generation;
    update({ ...idle });
    await teardown();
    if (roomKey && (gen === generation || snap.roomKey !== roomKey)) {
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
    const targetRoom = room;
    const targetGen = generation;
    set({ muted, pending: targetRoom && !muted ? "mic" : null });
    if (targetRoom) {
      const stale = () => room !== targetRoom || generation !== targetGen;
      try {
        await media.setMicrophoneEnabled(targetRoom, !muted);
        if (stale()) return;
        set({ pending: null });
      } catch {
        if (stale()) return;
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
    const targetRoom = room;
    const targetGen = generation;
    set({ cameraOn: on, pending: targetRoom && on ? "camera" : null });
    if (targetRoom) {
      const stale = () => room !== targetRoom || generation !== targetGen;
      try {
        const live = (await media.setCameraEnabled(targetRoom, on)) && on;
        if (stale()) return;
        set({
          cameraOn: live,
          pending: null,
          ...(on && !live ? { error: messages.cameraDenied } : {}),
        });
      } catch {
        if (stale()) return;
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

// Mobile media-plane owner — the RN sibling of web's lib/calls/callManager.
// One LiveKit Room lives here (module singleton, never React state); screens
// read the small snapshot via useSyncExternalStore and call these methods.
// The convex CONTROL PLANE is the same one web ships: joinRoom / heartbeat /
// leaveRoom / invite / respondInvite / mintAccessToken — mobile adds no
// server surface.
//
// RN differences from web, deliberately:
// - AudioSession: iOS needs an explicit AVAudioSession start before capture
//   and stop after (registerGlobals auto-configures the category).
// - No DOM <audio> pool — the native SDK plays subscribed audio itself.
// - No beforeunload — AppState is not a leave signal (backgrounding a call is
//   LEGITIMATE on a phone; the 45s server lease covers a killed app).
// - Camera flip and speakerphone toggle are first-class (phone ergonomics).
import { Room, RoomEvent, Track, ConnectionState } from "livekit-client";
import type { Participant } from "livekit-client";
import {
  getLivekit,
  ensureLivekitGlobals,
  callsNativeAvailable,
} from "./livekitNative";

// AudioSession from the guarded native module (null on a binary that lacks it).
const audioSession = () => getLivekit()?.AudioSession ?? null;
import { api } from "@codecast/convex/convex/_generated/api";
import { convex } from "../convex";
import { CALL_HEARTBEAT_MS } from "@codecast/calls/callRoomKeys";
import { localTranscribeLanguages } from "@codecast/calls/transcribeLanguage";
import {
  createCallSessionController,
  type CallSessionPhase,
  type CallSessionSnapshot,
  type CallTrackSource,
  isCallSessionActive,
} from "@codecast/calls/call-session-controller";
import { humanizeConvexError } from "@codecast/convex-errors/convexErrors";

export type CallPhase = CallSessionPhase;

export type CallSnapshot = CallSessionSnapshot & {
  frontCamera: boolean;
  speakerOn: boolean;
};

const MIC_DENIED = "Microphone access is off — allow it in Settings › Codecast";
const CAMERA_DENIED = "Camera access is off — allow it in Settings › Codecast";

const TRACK_SOURCE: Record<CallTrackSource, Track.Source> = {
  microphone: Track.Source.Microphone,
  camera: Track.Source.Camera,
  screen_share: Track.Source.ScreenShare,
};

const PARTICIPANT_EVENTS = [
  RoomEvent.ParticipantConnected,
  RoomEvent.ParticipantDisconnected,
  RoomEvent.TrackSubscribed,
  RoomEvent.TrackUnsubscribed,
  RoomEvent.TrackUnpublished,
  RoomEvent.TrackMuted,
  RoomEvent.TrackUnmuted,
  RoomEvent.LocalTrackPublished,
  RoomEvent.LocalTrackUnpublished,
] as const;

const controller = createCallSessionController<
  Room,
  { frontCamera: boolean; speakerOn: boolean }
>({
  heartbeatMs: CALL_HEARTBEAT_MS,
  extra: { frontCamera: true, speakerOn: true },
  messages: {
    micDenied: MIC_DENIED,
    cameraDenied: CAMERA_DENIED,
    joinFailed: (err: any) =>
      err?.message?.includes("permission") || err?.name === "NotAllowedError"
        ? MIC_DENIED
        : humanizeConvexError(err, "Could not join the huddle").slice(0, 160),
  },
  control: {
    joinRoom: ({ roomKey, muted }) =>
      convex.mutation(api.calls.joinRoom, {
        room_key: roomKey,
        muted,
        languages: localTranscribeLanguages(),
      }),
    mintAccessToken: (roomKey) =>
      convex.action(api.calls.mintAccessToken, { room_key: roomKey }),
    heartbeat: ({ roomKey, muted, camera, sharing }) =>
      convex.mutation(api.calls.heartbeat, {
        room_key: roomKey,
        muted,
        camera,
        sharing,
        languages: localTranscribeLanguages(),
      }) as Promise<{ ok?: boolean } | null>,
    leaveRoom: ({ roomKey, hangup }) =>
      convex.mutation(api.calls.leaveRoom, {
        room_key: roomKey,
        ...(hangup ? { hangup: true } : {}),
      }),
  },
  media: {
    unavailableReason: () =>
      callsNativeAvailable() && ensureLivekitGlobals()
        ? null
        : "Huddles need an app update — install the latest build to join.",
    createRoom: () =>
      new Room({
        adaptiveStream: { pixelDensity: "screen" },
        dynacast: true,
      }),
    listen(r, emit) {
      r.on(RoomEvent.ActiveSpeakersChanged, (speakers: Participant[]) => {
        emit({ type: "speakers", identities: speakers.map((s) => s.identity) });
      });
      for (const event of PARTICIPANT_EVENTS)
        r.on(event, () => emit({ type: "participants" }));
      r.on(RoomEvent.Disconnected, () => emit({ type: "disconnected" }));
      r.on(RoomEvent.ConnectionStateChanged, (state: ConnectionState) => {
        emit({
          type: "connection",
          state:
            state === ConnectionState.Connected
              ? "connected"
              : state === ConnectionState.Reconnecting
                ? "reconnecting"
                : "other",
        });
      });
    },
    participants: (r) =>
      [r.localParticipant, ...r.remoteParticipants.values()].map(
        (p: Participant) => ({
          identity: p.identity,
          name: p.name,
          metadata: p.metadata,
          kind: p.kind,
          isLocal: p === r.localParticipant,
          publication: (source: CallTrackSource) =>
            p.getTrackPublication(TRACK_SOURCE[source]),
        }),
      ),
    setMicrophoneEnabled: async (r, on) => {
      await r.localParticipant.setMicrophoneEnabled(on);
    },
    setCameraEnabled: async (r, on) => {
      const pub = await r.localParticipant.setCameraEnabled(on, {
        facingMode: controller.getSnapshot().frontCamera
          ? "user"
          : "environment",
      });
      return !!pub?.track;
    },
    startAudio: async () => {
      await audioSession()!.startAudioSession();
    },
    stopAudio: async () => {
      await audioSession()?.stopAudioSession();
    },
    afterConnect: () => {
      // Speaker is the phone default for a huddle (people talk hands-free at a
      // desk); the earpiece toggle re-routes the live session.
      void applyAudioRoute(controller.getSnapshot().speakerOn);
    },
  },
});

const emit = (patch: Partial<CallSnapshot>) => controller.update(patch);

export function subscribeCall(cb: () => void): () => void {
  return controller.subscribe(cb);
}
export function getCallSnapshot(): CallSnapshot {
  return controller.getSnapshot();
}

export function getRoom(): Room | null {
  return controller.getRoom();
}

export type JoinOpts = {
  /** CallKit answered this call: it owns the AVAudioSession, so we must NOT
   *  start LiveKit's own (two owners = no audio). WebRTC's RTCAudioSession
   *  picks up CallKit's activation. */
  callKitManaged?: boolean;
  /** Join with the mic in this state. Default: the snapshot's current state
   *  (muted on a fresh app — the shoulder-tap contract). startHuddle passes
   *  false: ringing someone IS the intent to talk. */
  muted?: boolean;
};

export async function joinCall(
  roomKey: string,
  opts: JoinOpts = {},
): Promise<void> {
  await controller.join(roomKey, {
    muted: opts.muted,
    audioManaged: opts.callKitManaged,
  });
}

/** A leave is a hang-up (the person pressed End) unless `hangup: false`
 *  says the call fell away under them: the server stops a recording the
 *  moment the last teammate hangs up, and gives a fall-away the time to come
 *  back (calls.leaveRoom). */
export async function leaveCall(opts?: { hangup?: boolean }): Promise<void> {
  await controller.leave(opts);
}

export async function setMuted(muted: boolean): Promise<void> {
  await controller.setMuted(muted);
}

export async function setCamera(on: boolean): Promise<void> {
  await controller.setCamera(on);
}

export async function flipCamera(): Promise<void> {
  const next = !getCallSnapshot().frontCamera;
  emit({ frontCamera: next });
  const room = controller.getRoom();
  if (!room || !getCallSnapshot().cameraOn) return;
  // livekit-react-native camera tracks restart with new constraints.
  const pub = room.localParticipant.getTrackPublication(Track.Source.Camera);
  const track: any = pub?.track;
  if (track?.restartTrack) {
    try {
      await track.restartTrack({ facingMode: next ? "user" : "environment" });
    } catch {}
  }
}

// Route the LIVE session (configureAudio's ios.defaultOutput is only a
// pre-connect default that the native auto policy overrides): the mode
// switch (voiceChat = earpiece-preferring, videoChat = speaker-preferring)
// comes first because a category/mode change clears any existing output
// override, then the explicit override on top.
async function applyAudioRoute(speakerOn: boolean): Promise<void> {
  const AudioSession = audioSession();
  if (!AudioSession) return;
  try {
    await AudioSession.setAppleAudioConfiguration({
      audioCategory: "playAndRecord",
      audioCategoryOptions: [
        "allowBluetooth",
        "allowBluetoothA2DP",
        "allowAirPlay",
        "mixWithOthers",
      ],
      audioMode: speakerOn ? "videoChat" : "voiceChat",
    } as any);
    await AudioSession.selectAudioOutput(
      speakerOn ? "force_speaker" : "default",
    );
  } catch {}
}

export async function setSpeaker(on: boolean): Promise<void> {
  emit({ speakerOn: on });
  if (isCallSessionActive(getCallSnapshot().phase)) {
    await applyAudioRoute(on);
  }
}

// ── ringing (same shapes as web) ──────────────────────────────────────────

// Ring people into a room, joining it yourself first. The caller's mic goes
// LIVE — tapping "huddle at someone" is the intent to talk (joining an
// existing room stays muted, the shoulder-tap contract).
export async function startHuddle(opts: {
  roomKey: string;
  toUserIds: string[];
  anchorTitle?: string;
  ringChannel?: boolean;
}) {
  await joinCall(opts.roomKey, { muted: false });
  if (getCallSnapshot().phase !== "connected") return;
  await ringInto(opts.roomKey, opts.toUserIds, opts.anchorTitle, {
    ringChannel: opts.ringChannel,
  });
}

// Ring people into a room you are already in ("add people"); the ring is
// their grant to a room they are not otherwise a member of. A refused ring
// must not leave the caller sitting in silence believing phones are ringing:
// the error lands in the call snapshot, which the call screen shows.
export async function ringInto(
  roomKey: string,
  toUserIds: string[],
  anchorTitle?: string,
  opts?: { ringChannel?: boolean },
) {
  if (toUserIds.length === 0 && !opts?.ringChannel) return;
  try {
    await convex.mutation(api.calls.invite, {
      room_key: roomKey,
      to_users: toUserIds as any,
      anchor_title: anchorTitle,
      ring_channel: opts?.ringChannel,
    });
  } catch (err: any) {
    if (getCallSnapshot().roomKey === roomKey) {
      emit({
        error: humanizeConvexError(err, "Could not ring them").slice(0, 160),
      });
    }
  }
}

// May we still enter this room, and is anyone actually in it? Occupancy
// answers both at once: getRoomOccupancy returns a key only for a room the
// caller may join, and only while someone live is in it.
async function roomStillLive(roomKey: string): Promise<boolean> {
  const live = await convex
    .query(api.calls.getRoomOccupancy, { room_keys: [roomKey] })
    .catch(() => null);
  return !!(live as any)?.[roomKey]?.length;
}

export async function acceptInvite(
  inviteId: string,
  roomKey: string,
  opts: JoinOpts = {},
): Promise<void> {
  // Accepting while in ANOTHER live call must not destroy that call on
  // failure: remember it, and restore it if the ring turns out expired — an
  // error banner over a still-flowing call would also kill its heartbeat
  // (the closure gates on snap.roomKey).
  const prior = getCallSnapshot();
  const switching =
    prior.roomKey !== roomKey && isCallSessionActive(prior.phase);
  emit({ phase: "connecting", roomKey, error: null });
  try {
    const res = await convex.mutation(api.calls.respondInvite, {
      invite_id: inviteId as any,
      accept: true,
    });
    // A ring always outlives its invite. CallKit counts its 45s from when the
    // push LANDS; the invite counts the same 45s from when the server wrote
    // it, so the last seconds of every ring answer an invite that is already
    // expired. Failing there is wrong twice over: the phone was still ringing,
    // and the caller is usually still sitting in the room waiting. So a late
    // answer joins anyway when the call is genuinely still going — which is
    // what answering a phone means. Only a call nobody is in ends the attempt.
    if (res?.expired && !(await roomStillLive(roomKey))) {
      if (switching) emit({ ...prior });
      else emit({ phase: "error", error: "That call already ended" });
      return;
    }
    // Release the old seat immediately — joinCall tears down its media, but
    // only leaveRoom frees the lease before the 45s sweep.
    if (switching && prior.roomKey) {
      convex
        .mutation(api.calls.leaveRoom, { room_key: prior.roomKey })
        .catch(() => {});
    }
    // Join the room the server ACCEPTED — a re-ring can move an invite. An
    // expired ring names no room, so fall back to the one we were rung into.
    await joinCall(res?.room_key ?? roomKey, opts);
  } catch (err: any) {
    if (switching) emit({ ...prior });
    else
      emit({
        phase: "error",
        error: humanizeConvexError(err, "Could not join").slice(0, 160),
      });
  }
}

export async function declineInvite(inviteId: string): Promise<void> {
  await convex
    .mutation(api.calls.respondInvite, {
      invite_id: inviteId as any,
      accept: false,
    })
    .catch(() => {});
}

// Dev-only harness hooks, mirroring web's __callManager: the simulator e2e
// drives the app over the Hermes inspector, and a dynamic import there would
// be a second module instance with empty state.
if (__DEV__) {
  (global as any).__call = {
    joinCall,
    leaveCall,
    setMuted,
    setCamera,
    flipCamera,
    setSpeaker,
    startHuddle,
    acceptInvite,
    declineInvite,
    snapshot: getCallSnapshot,
    room: getRoom,
    // Paint a call with no room behind it: the store shots mode
    // (lib/storeShots) stages the huddle screen this way.
    stage: (patch: Partial<CallSnapshot>) => emit(patch),
  };
}

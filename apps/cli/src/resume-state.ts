import { AccountLifecycleGate } from "./accountLifecycleGate.js";
import type { ResumeFatalReason } from "./daemon-commands/dependencies.js";

export type OwnerInfo =
  | {
      ownerDeviceId?: string | null;
      ownerIsRemote?: boolean;
      ownerOnline?: boolean;
    }
  | null
  | undefined;

export type ResumeOwnerVerdict =
  | "proceed"
  | "owned_by_other_device"
  | "remote_unowned"
  | "remote_no_conversation";

export const resumeSessionCache = new Map<string, string>();

// When each session last finished a resume. The hibernation policy refuses to
// park a session somebody just asked for; the reaper has no equivalent because
// a five-hour-idle transcript already proves nobody resumed it.
export const lastResumeAt = new Map<string, number>();

// Sessions whose liveness we heartbeat. A single global flush loop batches all
// of these into ONE mutation per tick (flushManagedHeartbeats) instead of one
// mutation per session — so the inbox/plans/tasks subscriptions, which collect
// every managed_sessions row, are invalidated once per flush rather than once
// per session per 30s. See managedSessions:heartbeatBatch. The tick interval
// (HEARTBEAT_FLUSH_INTERVAL_MS) is owned by @codecast/sessions/agentStatus: the
// window that decides a daemon is dead is derived from it, so the two cannot
// be set apart from each other.
export const managedHeartbeatSessions = new Set<string>();

/** The largest window resumeReadinessPollMs can return. */
export const MAX_RESUME_READINESS_POLL_MS = 120_000;

export const accountLifecycleGate = new AccountLifecycleGate();

export const resumeInFlight = new Map<string, Promise<boolean>>();

export const resumeInFlightStarted = new Map<string, number>();

// Must stay STRICTLY LARGER than the longest a single resume can legitimately
// take, or the guard expires under a healthy resume and admits a second one into
// the SAME tmux name — observed live on jx78ksdh85pw: the first resume ran 128s
// (see resumeReadinessPollMs), the 120s guard called it stale, and the second
// attempt died on `duplicate session: cc-resume-c731de13` after typing a second
// `claude --resume` line into the pane the first was still booting. Derived from
// the readiness ceiling plus setup (kill, new-session, JSONL relocate, model
// scan) so raising a tier can never silently re-open that window.
export const RESUME_IN_FLIGHT_TIMEOUT_MS =
  MAX_RESUME_READINESS_POLL_MS + 60_000;

// After `claude` is typed into the pane it reads the keychain as it starts.
// Holding the account-switch gate for the whole readiness poll (transcript
// replay, 30–180s) made a click-to-switch hang for minutes on a busy box
// (2026-09-15: switch to "personal" sat 3m14s behind in-flight resumes).
// This grace covers that read; the prompt wait runs without the hold.
export const CLAUDE_SPAWN_CREDENTIAL_GRACE_MS = 1_500;

export const resumeFatalReasons = new Map<string, ResumeFatalReason>();

// Conversations whose server copy holds nothing a transcript can be built
// from (hasResumableMessages), as found by a repair. With a fatal resume
// reason on the session this is final: no path can deliver into it.
export const unresumableConversations = new Set<string>();

// ─── Hibernation ───────────────────────────────────────────────────────────
// Park healthy sessions to keep the live fleet under max_live_sessions. The
// policy (which sessions, in what order, how many) is pure and lives in
// hibernation.ts; this is the pass that gathers the facts, applies the three
// gates too expensive to run fleet-wide, and calls the reaper's teardown.
//
// Every dependency goes through an injected io so the test can drive the fleet
// without a real one. The production io below is the only place that touches
// tmux, the transcript or Convex.
export type HibernationReservation = {
  done: Promise<void>;
  cancelled: boolean;
  committing: boolean;
  cancel(): void;
};

export const hibernationInFlight = new Map<string, HibernationReservation>();

export type HibernationExit = {
  phase: "committing" | "parked";
  replayStop?: () => void;
};

export const expectedHibernationExits = new Map<string, HibernationExit>();

// ── Fresh-launch pane readiness ──────────────────────────────────────────────
// Shared by first-message delivery (tryStartedTmux) and discovery below: both
// need to know whether a pane the daemon just launched is at its input prompt.
// The prompt pattern is per client, from the registry: Claude/cursor ❯ or ⏵,
// Codex > at line end, Gemini > at line end or "gemini". It intentionally
// DISAGREES with the shared /[❯›]/ of the resume-readiness / picker paths; the
// registry's promptReadyPattern encodes THIS fresh-launch site. Do not collapse
// the two.
export type StartedPaneState = "ready" | "booting" | "trust" | "fatal" | "gone";

export const fatalPaneSince = new Map<string, number>();

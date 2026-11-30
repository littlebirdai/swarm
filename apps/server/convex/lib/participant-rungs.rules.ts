import { v } from "convex/values";

export const GRANTED_RUNGS = ["view", "suggest", "drive", "type"] as const;
export type GrantedRung = (typeof GRANTED_RUNGS)[number];
export type Rung = GrantedRung | "owner";

const LADDER: readonly Rung[] = [...GRANTED_RUNGS, "owner"];

export const participantRungValidator = v.union(
  v.literal("view"),
  v.literal("suggest"),
  v.literal("drive"),
  v.literal("type"),
);

export function rungRank(rung: Rung): number {
  return LADDER.indexOf(rung);
}

export function atLeast(rung: Rung | null | undefined, floor: Rung): boolean {
  return !!rung && rungRank(rung) >= rungRank(floor);
}

export type SessionAction =
  | "read"
  | "suggest"
  | "queue"
  | "steer"
  | "answer_routine_prompt"
  | "watch_terminal"
  | "type"
  | "interrupt"
  | "answer_permission_prompt"
  | "take_over"
  | "grant"
  | "stop";

export const ACTION_RUNG: Record<SessionAction, Rung> = {
  read: "view",
  watch_terminal: "type",
  suggest: "suggest",
  queue: "drive",
  steer: "drive",
  answer_routine_prompt: "drive",
  type: "type",
  interrupt: "owner",
  answer_permission_prompt: "owner",
  take_over: "owner",
  grant: "owner",
  stop: "owner",
};

const MINUTE_MS = 60_000;

function configuredMs(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function participantLapseSettings() {
  return {
    driveIdleMs: configuredMs("PARTICIPANT_DRIVE_IDLE_MS", 15 * MINUTE_MS),
    typeIdleMs: configuredMs("PARTICIPANT_TYPE_IDLE_MS", 15 * MINUTE_MS),
    shareLinkMs: configuredMs(
      "SHARE_LINK_LIFETIME_MS",
      7 * 24 * 60 * MINUTE_MS,
    ),
  };
}

export type LapsingRung = "drive" | "type";
export const LAPSING_RUNGS: readonly LapsingRung[] = ["drive", "type"];

export function rungIdleMs(rung: LapsingRung): number {
  const settings = participantLapseSettings();
  return rung === "type" ? settings.typeIdleMs : settings.driveIdleMs;
}

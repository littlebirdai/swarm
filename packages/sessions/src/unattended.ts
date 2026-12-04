// How every unattended session opens: a workflow station's hand
// (apps/cli/src/workflow/nodePrompt.ts stationBrief) and a `swarm spawn
// --unattended` run. A role's hand is a worker of the session that started it
// and opens on that session's brief alone.
// It says only what is true of all of them. What one kind of run may do (its
// branch, its ending command) belongs to that run's own brief.
export function unattendedOpening(
  startedBy = "an automated codecast run",
): string {
  return [
    `You are running unattended: ${startedBy} started this session, and no person is watching it.`,
    "It reads only how your turn ends, so end with the command your brief names. If it names none, pin the outcome with `swarm state --status done`, or `--status blocked` if you could not finish.",
    "Nobody answers a question asked here. A decision that is genuinely a person's (what they intend where nothing written settles it, a fact only they hold, money beyond what this run was given, or an irreversible change whose mistake would reach many people) goes through `swarm decide`, and you wait for the answer. Decide the rest yourself and say what you chose.",
  ].join("\n");
}

/** The opening, then the brief. `startedBy` names the run when the caller knows it. */
export function applyUnattended(prompt: string, startedBy?: string): string {
  return `${unattendedOpening(startedBy)}\n\n${prompt}`;
}

export function isUnattendedConversation(
  conv: { unattended?: boolean } | null | undefined,
): boolean {
  return conv?.unattended === true;
}

/**
 * Which of a person's sessions an activity count covers: the ones they were
 * at (attended) or the ones running with nobody watching
 * (isUnattendedConversation). Absent means both.
 */
export type Attendance = "attended" | "unattended";

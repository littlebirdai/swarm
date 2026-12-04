// Files the CLI installs under ~/.claude, embedded at build time.
//
// A compiled binary carries no source tree beside it. The orchestration
// installer resolved `../orchestration` relative to the executable and, on
// every release install, found nothing and wrote nothing: the v1.1.132 binary
// contains none of the orchestrate skill's text. Text imports put the bytes
// inside the binary, the way browser/appIdentity.ts embeds its icon and
// computer/helperPayload.ts its helper tar, so a brew install and
// `bun run src/main.ts` install the same files.
//
// Adding a skill is three edits, and bundledSkills.test.ts fails when any one
// of them is missing: a directory apps/cli/skills/<name>/SKILL.md whose
// frontmatter `name` equals the directory name (the agentskills.io identity
// rule the capability inventory enforces), one import here, and the name in
// SWARM_SKILL_NAMES (swarmOwned.ts) so the home mirror never prunes it.
//
// The set installs as ONE snippet, `skills`, so the Settings page, the wizard
// and `swarm install skills` all toggle it the way they toggle memory or tasks.

import { SWARM_SKILL_NAMES, ORCH_AGENT_FILES } from "./swarmOwned.js";

import orchestrateSkill from "../orchestration/skills/orchestrate/SKILL.md" with { type: "text" };
import implementerAgent from "../orchestration/agents/implementer.md" with { type: "text" };
import reviewerAgent from "../orchestration/agents/reviewer.md" with { type: "text" };
import criticAgent from "../orchestration/agents/critic.md" with { type: "text" };
import agentCompleteScript from "../orchestration/scripts/agent-complete.sh" with { type: "text" };
import regroundScript from "../orchestration/scripts/reground.sh" with { type: "text" };
import orchestrationHooks from "../orchestration/hooks.json";

import whySkill from "../skills/swarm-why/SKILL.md" with { type: "text" };
import conflictsSkill from "../skills/swarm-conflicts/SKILL.md" with { type: "text" };
import secondOpinionSkill from "../skills/swarm-second-opinion/SKILL.md" with { type: "text" };
import standupSkill from "../skills/swarm-standup/SKILL.md" with { type: "text" };
import pickupSkill from "../skills/swarm-pickup/SKILL.md" with { type: "text" };
import handoffSkill from "../skills/swarm-handoff/SKILL.md" with { type: "text" };
import planSkill from "../skills/swarm-plan/SKILL.md" with { type: "text" };
import researchSkill from "../skills/swarm-research/SKILL.md" with { type: "text" };
import shipSkill from "../skills/swarm-ship/SKILL.md" with { type: "text" };
import deploySkill from "../skills/swarm-deploy/SKILL.md" with { type: "text" };
import verifySkill from "../skills/swarm-verify/SKILL.md" with { type: "text" };
import reviewSkill from "../skills/swarm-review/SKILL.md" with { type: "text" };
import learnSkill from "../skills/swarm-learn/SKILL.md" with { type: "text" };
import morningSkill from "../skills/swarm-morning/SKILL.md" with { type: "text" };
import eodSkill from "../skills/swarm-eod/SKILL.md" with { type: "text" };
import bakeoffSkill from "../skills/swarm-bakeoff/SKILL.md" with { type: "text" };
import lessonsSkill from "../skills/swarm-lessons/SKILL.md" with { type: "text" };
import passSkill from "../skills/swarm-pass/SKILL.md" with { type: "text" };
import askteamSkill from "../skills/swarm-ask-team/SKILL.md" with { type: "text" };
import triageSkill from "../skills/swarm-triage/SKILL.md" with { type: "text" };
import fromcallSkill from "../skills/swarm-from-call/SKILL.md" with { type: "text" };
import loopSkill from "../skills/swarm-loop/SKILL.md" with { type: "text" };
import worktreeSkill from "../skills/swarm-worktree/SKILL.md" with { type: "text" };
import rethinkSkill from "../skills/swarm-rethink/SKILL.md" with { type: "text" };
import orgSkill from "../skills/swarm-org/SKILL.md" with { type: "text" };
import modSkill from "../skills/swarm-mod/SKILL.md" with { type: "text" };
import motionSkill from "../skills/swarm-motion/SKILL.md" with { type: "text" };
import dashboardSkill from "../skills/swarm-dashboard/SKILL.md" with { type: "text" };

export interface OrchestrationHookEntry {
  matcher?: string;
  hooks: Array<{ type: string; command: string; timeout?: number }>;
}

/** The orchestration snippet's files: one skill, the three agents, the hook
 *  scripts and the settings.json entries that point at them. */
export const ORCHESTRATION_BUNDLE = {
  skill: orchestrateSkill,
  agents: {
    "implementer.md": implementerAgent,
    "reviewer.md": reviewerAgent,
    "critic.md": criticAgent,
  } satisfies Record<(typeof ORCH_AGENT_FILES)[number], string>,
  scripts: {
    "agent-complete.sh": agentCompleteScript,
    "reground.sh": regroundScript,
  } as Record<string, string>,
  hooks: (
    orchestrationHooks as { hooks: Record<string, OrchestrationHookEntry[]> }
  ).hooks,
};

export interface BundledSkill {
  /** Directory name under ~/.claude/skills, equal to the frontmatter name. */
  name: (typeof SWARM_SKILL_NAMES)[number];
  body: string;
}

/** The codecast skills: slash commands over the team's shared state. */
export const BUNDLED_SKILLS: readonly BundledSkill[] = [
  { name: "swarm-why", body: whySkill },
  { name: "swarm-conflicts", body: conflictsSkill },
  { name: "swarm-second-opinion", body: secondOpinionSkill },
  { name: "swarm-standup", body: standupSkill },
  { name: "swarm-pickup", body: pickupSkill },
  { name: "swarm-handoff", body: handoffSkill },
  { name: "swarm-plan", body: planSkill },
  { name: "swarm-research", body: researchSkill },
  { name: "swarm-ship", body: shipSkill },
  { name: "swarm-deploy", body: deploySkill },
  { name: "swarm-verify", body: verifySkill },
  { name: "swarm-review", body: reviewSkill },
  { name: "swarm-learn", body: learnSkill },
  { name: "swarm-morning", body: morningSkill },
  { name: "swarm-eod", body: eodSkill },
  { name: "swarm-bakeoff", body: bakeoffSkill },
  { name: "swarm-lessons", body: lessonsSkill },
  { name: "swarm-pass", body: passSkill },
  { name: "swarm-ask-team", body: askteamSkill },
  { name: "swarm-triage", body: triageSkill },
  { name: "swarm-from-call", body: fromcallSkill },
  { name: "swarm-loop", body: loopSkill },
  { name: "swarm-worktree", body: worktreeSkill },
  { name: "swarm-rethink", body: rethinkSkill },
  { name: "swarm-org", body: orgSkill },
  { name: "swarm-mod", body: modSkill },
  { name: "swarm-motion", body: motionSkill },
  { name: "swarm-dashboard", body: dashboardSkill },
];

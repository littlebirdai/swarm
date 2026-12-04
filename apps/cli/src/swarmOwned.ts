/**
 * What codecast itself installs into a user's home, in one importable table.
 *
 * Three writers used to carry these names as private literals: the hook
 * installer (now harnessHooksInstall.ts, then literals in index.ts), the
 * orchestration installer (skill dir, three agent files, the
 * `/.swarm/orchestration/` marker its settings.json hooks are found by) and
 * stableContext.ts (`stable-feed.sh`). The cloud home mirror (cloud/mirror)
 * needs the same list to know what NOT to ship: a swarm-owned skill or
 * hook shipped as user content would be pruned the moment the laptop turned
 * the feature off, and re-created by the host a minute later. index.ts cannot
 * be imported for this (it calls program.parse on load), so the names live
 * here and index.ts / stableContext.ts import them.
 */

import * as path from "node:path";

/** The hook scripts codecast writes into ~/.claude/hooks/. */
export const SWARM_HOOK_SCRIPTS = [
  "swarm-status.sh",
  "swarm-shell-changes.sh",
  "swarm-prompt.sh",
  "session-register.sh",
  "thread-state.sh",
  "task-pulse.sh",
  "task-context.sh",
  "stable-feed.sh",
  "swarm-session-trailer.sh",
] as const;

/**
 * The statusline hook (statuslineHook.ts), registered as the statusLine
 * command rather than under a hook event; harnessHooksInstall.ts writes it
 * with the rest. Owned like the others: a copy
 * mirrored to a host is overwritten there and reads as a remote edit.
 */
export const STATUSLINE_HOOK_SCRIPT = "swarm-statusline.sh";

/** The stable-context SessionStart hook file (installed by stableContext.ts). */
export const STABLE_FEED_HOOK_FILE =
  "stable-feed.sh" satisfies (typeof SWARM_HOOK_SCRIPTS)[number];

/** Orchestration hook commands live under this path; it is how their
 *  settings.json entries are recognised and replaced. */
export const ORCH_MARKER = "/.swarm/orchestration/";

/** Home-relative path of the orchestration skill directory. */
export const ORCH_SKILL_REL = ".claude/skills/swarm-orchestrate";

export const SWARM_SKILL_NAMES = [
  "swarm-why",
  "swarm-conflicts",
  "swarm-second-opinion",
  "swarm-standup",
  "swarm-pickup",
  "swarm-handoff",
  "swarm-plan",
  "swarm-research",
  "swarm-ship",
  "swarm-deploy",
  "swarm-verify",
  "swarm-review",
  "swarm-learn",
  "swarm-morning",
  "swarm-eod",
  "swarm-bakeoff",
  "swarm-lessons",
  "swarm-pass",
  "swarm-ask-team",
  "swarm-triage",
  "swarm-from-call",
  "swarm-loop",
  "swarm-worktree",
  "swarm-rethink",
  "swarm-org",
  "swarm-mod",
  "swarm-motion",
  "swarm-dashboard",
] as const;

export const LEGACY_SKILL_NAMES = [
  "cast-why",
  "cast-conflicts",
  "cast-second-opinion",
  "cast-standup",
  "cast-pickup",
  "cast-handoff",
  "cast-plan",
  "cast-research",
  "cast-ship",
  "cast-deploy",
  "cast-verify",
  "cast-review",
  "cast-learn",
  "cast-morning",
  "cast-eod",
  "cast-bakeoff",
  "cast-lessons",
  "cast-pass",
  "cast-ask-team",
  "cast-triage",
  "cast-from-call",
  "cast-loop",
  "cast-worktree",
  "cast-rethink",
  "cast-org",
  "cast-mod",
  "cast-motion",
  "cast-dashboard",
] as const;

export const LEGACY_HOOK_SCRIPTS = [
  "codecast-status.sh",
  "codecast-shell-changes.sh",
  "codecast-prompt.sh",
  "codecast-session-trailer.sh",
  "codecast-statusline.sh",
] as const;

export const LEGACY_ORCH_MARKER = "/.codecast/orchestration/";
export const LEGACY_ORCH_SKILL_REL = ".claude/skills/codecast-orchestrate";

export const LEGACY_OWNED = {
  hookScripts: LEGACY_HOOK_SCRIPTS,
  orchSkillRel: LEGACY_ORCH_SKILL_REL,
  skillNames: LEGACY_SKILL_NAMES,
} as const;

export function isOrchestrationCommand(command: unknown): boolean {
  return (
    typeof command === "string" &&
    (command.includes(ORCH_MARKER) || command.includes(LEGACY_ORCH_MARKER))
  );
}

/** The agent definitions the orchestration snippet installs under ~/.claude/agents/. */
export const ORCH_AGENT_FILES = [
  "implementer.md",
  "reviewer.md",
  "critic.md",
] as const;

/**
 * Every home-relative path codecast owns. A path equal to one of these, or
 * under one of the directories, is never mirrored and never pruned.
 */
export const SWARM_OWNED_HOME_PATHS: readonly string[] = [
  ORCH_SKILL_REL,
  ...SWARM_SKILL_NAMES.map((name) => `.claude/skills/${name}`),
  ...ORCH_AGENT_FILES.map((f) => `.claude/agents/${f}`),
  ...[...SWARM_HOOK_SCRIPTS, STATUSLINE_HOOK_SCRIPT].map(
    (f) => `.claude/hooks/${f}`,
  ),
  // The rules file older codecast releases wrote; `swarm uninstall` still removes it.
  ".cursor/rules/codecast.mdc",
  ".swarm",
  LEGACY_ORCH_SKILL_REL,
  ...LEGACY_SKILL_NAMES.map((name) => `.claude/skills/${name}`),
  ...LEGACY_HOOK_SCRIPTS.map((f) => `.claude/hooks/${f}`),
  ".codecast",
];

/**
 * Is this hook command one codecast installed? True for the hook
 * scripts (by basename, any home), for anything under a `.swarm/hooks/`
 * directory (the codex/cursor/opencode stable-feed wrappers) and for the
 * orchestration scripts (`/.swarm/orchestration/`). A user's own hook that
 * happens to sit in the same ~/.claude/hooks directory is not.
 */
export function isCodecastHookCommand(
  command: string | undefined | null,
  home?: string,
): boolean {
  if (typeof command !== "string" || !command.trim()) return false;
  if (command.includes(ORCH_MARKER)) return true;
  if (command.includes(LEGACY_ORCH_MARKER)) return true;
  if (command.includes("/.swarm/hooks/")) return true;
  if (command.includes("/.codecast/hooks/")) return true;
  if (
    home &&
    (command.includes(path.posix.join(home, ".swarm", "hooks") + "/") ||
      command.includes(path.posix.join(home, ".codecast", "hooks") + "/"))
  )
    return true;
  const first = command.trim().split(/\s+/)[0] ?? "";
  const base = path.posix.basename(first);
  return (
    base === STATUSLINE_HOOK_SCRIPT ||
    (SWARM_HOOK_SCRIPTS as readonly string[]).includes(base) ||
    (LEGACY_HOOK_SCRIPTS as readonly string[]).includes(base)
  );
}

/** Is this home-relative path (posix) one codecast owns, or inside one? */
export function isCodecastOwnedHomePath(rel: string): boolean {
  const clean = rel.replace(/^\.\//, "").replace(/\/+$/, "");
  // `.codecast-owned.<file>` beside a settings file is the ownership ledger applyOwnedJson keeps (capabilities/ownedJson.ts).
  if (path.posix.basename(clean).startsWith(".codecast-owned.")) return true;
  return SWARM_OWNED_HOME_PATHS.some(
    (owned) => clean === owned || clean.startsWith(`${owned}/`),
  );
}

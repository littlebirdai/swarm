import { describe, expect, test } from "bun:test";
import { HARNESS_HOOKS } from "@swarm/agent-clients/harnessHooks";
import { BUNDLED_SKILLS } from "./bundledSkills";
import {
  SWARM_HOOK_SCRIPTS,
  SWARM_SKILL_NAMES,
  isCodecastHookCommand,
  isCodecastOwnedHomePath,
} from "./swarmOwned";

describe("SWARM_HOOK_SCRIPTS is the set the installers actually write", () => {
  test("every hook HARNESS_HOOKS registers is listed, and nothing else is but the retired one", () => {
    const registered = new Set<string>(
      HARNESS_HOOKS.filter((h) => h.kind === "hook").map((h) => h.file),
    );
    expect(registered.size).toBeGreaterThan(0);
    const listed = new Set<string>(SWARM_HOOK_SCRIPTS);
    for (const name of registered) expect(listed.has(name)).toBe(true);
    // The retired Bash edit capture stays owned: settings.json copies elsewhere may still name it.
    for (const name of listed)
      expect(registered.has(name) || name === "swarm-shell-changes.sh").toBe(
        true,
      );
  });
});

describe("isCodecastHookCommand", () => {
  test.each([
    "/Users/x/.claude/hooks/thread-state.sh",
    "/home/u/.claude/hooks/stable-feed.sh",
    "/home/u/.swarm/hooks/stable-feed-codex.sh",
    "~/.swarm/orchestration/scripts/agent-complete.sh",
    "/home/u/.claude/hooks/swarm-status.sh --quiet",
    "/Users/x/.claude/hooks/swarm-prompt.sh",
  ])("%s is codecast's", (cmd) => {
    expect(isCodecastHookCommand(cmd, "/home/u")).toBe(true);
  });

  test.each([
    "/Users/x/.claude/hooks/my-formatter.sh",
    "/Users/x/.claude/hooks/thread-state-mine.sh",
    "npx prettier --write",
    "",
    undefined,
  ])("%s is the user's", (cmd) => {
    expect(isCodecastHookCommand(cmd, "/Users/x")).toBe(false);
  });
});

describe("isCodecastOwnedHomePath", () => {
  test("every bundled skill is protected from home mirror pruning", () => {
    const names = BUNDLED_SKILLS.map((skill) => skill.name);
    expect([...SWARM_SKILL_NAMES].sort()).toEqual([...names].sort());
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      expect(isCodecastOwnedHomePath(`.claude/skills/${name}/SKILL.md`)).toBe(
        true,
      );
      expect(
        isCodecastOwnedHomePath(`.claude/skills/${name}-fork/SKILL.md`),
      ).toBe(false);
    }
  });

  test("owned paths and their children are owned; siblings are not", () => {
    expect(
      isCodecastOwnedHomePath(".claude/skills/swarm-orchestrate/SKILL.md"),
    ).toBe(true);
    expect(isCodecastOwnedHomePath(".claude/agents/reviewer.md")).toBe(true);
    expect(isCodecastOwnedHomePath(".swarm/x")).toBe(true);
    expect(isCodecastOwnedHomePath(".claude/hooks/swarm-statusline.sh")).toBe(
      true,
    );
    expect(
      isCodecastOwnedHomePath(".claude/hooks/swarm-shell-changes.sh"),
    ).toBe(true);
    expect(isCodecastOwnedHomePath(".claude/hooks/task-pulse.sh")).toBe(true);
    expect(isCodecastOwnedHomePath(".claude/hooks/swarm-prompt.sh")).toBe(true);
    expect(isCodecastOwnedHomePath(".swarm/hooks/stable-feed-codex.sh")).toBe(
      true,
    );
    expect(isCodecastOwnedHomePath(".claude/skills/my-skill/SKILL.md")).toBe(
      false,
    );
    expect(isCodecastOwnedHomePath(".claude/agents/mine.md")).toBe(false);
    expect(isCodecastOwnedHomePath(".claude/hooks/mine.sh")).toBe(false);
    expect(
      isCodecastOwnedHomePath(".claude/skills/swarm-orchestrate-fork/SKILL.md"),
    ).toBe(false);
  });
});

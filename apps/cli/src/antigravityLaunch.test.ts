import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import { AGENT_CLIENTS } from "@codecast/agent-clients/agentClients";
import {
  buildLaunchArgs,
  buildPrintArgs,
  getPermissionFlags,
  permissionFlagsForMode,
} from "./launchCommand.js";
import {
  buildNonClaudeResumeCommand,
  isValidResumeSessionId,
} from "./resumeCommand.js";
import { argvSessionId, isResumeInvocation } from "./sessionProcessMatcher.js";
import {
  classifyGlyphlessClientPaneState,
  classifyLivePaneFor,
  isAntigravityTrustDialog,
} from "./tmuxPaneState.js";
import { sessionProcessGrepToken } from "@codecast/session-process";
import { buildBlankLaunchArgs, classifyStartedPane } from "./daemon.js";
import { classifyTranscriptTailFor } from "./transcript-turn-status.js";
import { planTrustPromptStep } from "./pane-input-guard.js";
import type { Config } from "./config/types.js";

// Pane frames captured from agy 1.5.14 in tmux (120x40), account and paths
// scrubbed: the first-launch trust dialog, the idle composer after it, the same
// pane while a shell command ran, and after the turn answered.
const pane = (name: string) =>
  fs.readFileSync(
    path.join(
      import.meta.dir,
      "__fixtures__",
      "antigravity",
      `pane-${name}.txt`,
    ),
    "utf8",
  );
const agy = AGENT_CLIENTS.antigravity;
const id = "42733a6f-f5ef-48ca-9f08-d571bd62efdd";

describe("launch", () => {
  test("L4 starts Antigravity without approval mode flags", () => {
    expect(getPermissionFlags("antigravity", null)).toBeNull();
    expect(buildBlankLaunchArgs("antigravity", null)).toEqual([]);
  });

  test.each(["--mode plan", "--dangerously-skip-permissions"])(
    "F rejects %s in Antigravity configuration",
    (configured) => {
      expect(() =>
        getPermissionFlags("antigravity", {
          agent_args: { antigravity: configured },
        } as Config),
      ).toThrow("agent_args.antigravity");
    },
  );

  test.each(["bypass", "plan", "acceptEdits"])(
    "F rejects the %s permission override for cast exec",
    (mode) => {
      expect(() => permissionFlagsForMode("antigravity", mode, "")).toThrow(
        "--permission-mode",
      );
    },
  );

  test("model and effort ride --model <base> --effort <level>, after configured args", () => {
    const { binaryArgs } = buildLaunchArgs({
      agentType: "antigravity",
      configuredArgs: "--add-dir /extra",
      permFlags: getPermissionFlags("antigravity", null),
      defaultFlags: null,
      modelAlias: "gemini-4-neon",
      requestedEffort: "low",
    });
    expect(binaryArgs).toEqual([
      "--add-dir",
      "/extra",
      "--model",
      "gemini-4-neon",
      "--effort",
      "low",
    ]);
    const unknownEffort = buildLaunchArgs({
      agentType: "antigravity",
      configuredArgs: "",
      permFlags: null,
      defaultFlags: null,
      requestedEffort: "ultra",
    });
    expect(unknownEffort.binaryArgs).toEqual([]);
  });

  test("cast exec: -p takes the prompt as its value, resume is --conversation", () => {
    const { binaryArgs, ignored } = buildPrintArgs({
      agentType: "antigravity",
      prompt: "say hi",
      configuredArgs: "",
      permFlags: getPermissionFlags("antigravity", null),
      defaultFlags: null,
      resumeId: id,
      outputFormat: "stream-json",
      worktree: true,
    });
    expect(binaryArgs).toEqual([
      "--conversation",
      id,
      "--output-format",
      "stream-json",
      "-p",
      "say hi",
    ]);
    expect(ignored).toEqual(["--worktree"]);
  });
});

describe("resume", () => {
  test("only a conversation uuid reaches the shell", () => {
    expect(isValidResumeSessionId("antigravity", id)).toBe(true);
    expect(isValidResumeSessionId("antigravity", "$(touch /tmp/x)")).toBe(
      false,
    );
    expect(isValidResumeSessionId("antigravity", "my-conversation-title")).toBe(
      false,
    );
  });

  test("the resume line carries the permission flag and model, like the launch", () => {
    const cmd = buildNonClaudeResumeCommand("antigravity", id, {
      permFlags: "--dangerously-skip-permissions",
      model: "gemini-4-neon",
      effort: "high",
    });
    expect(cmd).toContain(`agy --conversation ${id}`);
    expect(cmd).toContain("--dangerously-skip-permissions");
    expect(cmd).toContain("--model gemini-4-neon");
    expect(cmd).toContain("--effort high");
  });

  test("a running agy names its conversation on its command line", () => {
    expect(
      argvSessionId(`agy --dangerously-skip-permissions --conversation ${id}`),
    ).toBe(id);
    expect(isResumeInvocation("antigravity", `agy --conversation ${id}`)).toBe(
      true,
    );
    expect(
      isResumeInvocation("antigravity", "agy --dangerously-skip-permissions"),
    ).toBe(false);
    expect(sessionProcessGrepToken("antigravity", "claude")).toBe("agy");
  });
});

describe("pane", () => {
  test("injection readiness: trust is answered, a running turn is busy, an idle composer is ready", () => {
    expect(
      classifyGlyphlessClientPaneState(pane("trust"), agy.promptReadyPattern),
    ).toBe("trust");
    expect(
      classifyGlyphlessClientPaneState(pane("idle"), agy.promptReadyPattern),
    ).toBe("idle");
    expect(
      classifyGlyphlessClientPaneState(pane("busy"), agy.promptReadyPattern),
    ).toBe("busy");
    expect(
      classifyGlyphlessClientPaneState(pane("done"), agy.promptReadyPattern),
    ).toBe("idle");
    // The reaper's view goes through the same busy-first rule.
    expect(classifyLivePaneFor("antigravity", pane("busy"))).toBe("busy");
    expect(classifyLivePaneFor("antigravity", pane("done"))).toBe("idle");
  });

  test("a fresh launch is ready only once the composer and its footer are painted", () => {
    expect(
      classifyStartedPane(
        pane("trust"),
        agy.promptReadyPattern,
        agy.paneReadiness,
      ),
    ).toBe("trust");
    expect(
      classifyStartedPane(
        pane("idle"),
        agy.promptReadyPattern,
        agy.paneReadiness,
      ),
    ).toBe("ready");
    const halfPainted = pane("idle").replace(/\? for shortcuts/, "");
    expect(
      classifyStartedPane(
        halfPainted,
        agy.promptReadyPattern,
        agy.paneReadiness,
      ),
    ).toBe("booting");
  });

  test("the trust dialog's preselected Yes is confirmed by the shared highlight walker", () => {
    expect(isAntigravityTrustDialog(pane("trust"))).toBe(true);
    expect(isAntigravityTrustDialog(pane("idle"))).toBe(false);
    expect(planTrustPromptStep(pane("trust").split("\n"))).toEqual({
      action: "confirm",
      option: "> Yes, I trust this folder",
    });
  });

  test("turn state from the transcript tail routes to agy's classifier", () => {
    const classify = classifyTranscriptTailFor("antigravity");
    expect(classify).toBeDefined();
    expect(
      classify!(
        '{"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","content":"pong"}',
      ),
    ).toBe("idle");
  });
});

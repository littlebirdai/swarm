import { test, expect, describe } from "bun:test";
import { findModelOption } from "@codecast/agent-clients/agentClients";
import {
  assertApprovalLaunchFlags,
  buildLaunchArgs,
  buildPrintArgs,
  formatPrintCommand,
  getConfiguredAgentArgs,
  launchBinary,
  resolvePrintModelAlias,
} from "./launchCommand.js";

describe("launchBinary is a registry lookup matching the old binary if/else", () => {
  const noStable = { stable: () => null };
  test("codex/cursor-agent/gemini/claude", () => {
    expect(launchBinary("codex", noStable)).toBe("codex");
    expect(launchBinary("cursor", noStable)).toBe("cursor-agent");
    expect(launchBinary("gemini", noStable)).toBe("gemini");
    expect(launchBinary("claude", noStable)).toBe("claude");
  });
  test("claude launches from its fixed-path copy when macOS has one", () => {
    expect(
      launchBinary("claude", { stable: () => "/home/u/.codecast/bin/claude" }),
    ).toBe("/home/u/.codecast/bin/claude");
    expect(
      launchBinary("codex", { stable: () => "/home/u/.codecast/bin/claude" }),
    ).toBe("codex");
  });
});

describe("getConfiguredAgentArgs reads the legacy per-client named fields", () => {
  test("codex/claude read their field; cursor/gemini are empty", () => {
    const config = {
      codex_args: "--full-auto",
      claude_args: "--chrome",
    } as any;
    expect(getConfiguredAgentArgs("codex", config)).toBe("--full-auto");
    expect(getConfiguredAgentArgs("claude", config)).toBe("--chrome");
    expect(getConfiguredAgentArgs("cursor", config)).toBe("");
    expect(getConfiguredAgentArgs("gemini", config)).toBe("");
    expect(getConfiguredAgentArgs("codex", null)).toBe("");
  });
});

describe("buildLaunchArgs — targeted per-client behavior", () => {
  test.each(["max", "ultra"])(
    "codex: launches the Astra picker selection with %s effort",
    (effort) => {
      const model = findModelOption("codex", "gpt-6-astra");
      const { binaryArgs } = buildLaunchArgs({
        agentType: "codex",
        configuredArgs: "",
        permFlags: null,
        defaultFlags: null,
        modelAlias: model?.cliAlias,
        requestedEffort: effort,
      });
      expect(binaryArgs).toEqual([
        "-m",
        "gpt-6-astra",
        "-c",
        `model_reasoning_effort=${effort}`,
      ]);
    },
  );

  test("claude: --session-id appended unless already configured", () => {
    expect(
      buildLaunchArgs({
        agentType: "claude",
        configuredArgs: "",
        permFlags: null,
        defaultFlags: null,
        assignedClaudeSessionId: "abc",
      }).binaryArgs,
    ).toEqual(["--permission-mode", "default", "--session-id", "abc"]);
    expect(
      buildLaunchArgs({
        agentType: "claude",
        configuredArgs: "--session-id mine",
        permFlags: null,
        defaultFlags: null,
        assignedClaudeSessionId: "abc",
      }).binaryArgs,
    ).toEqual(["--session-id", "mine", "--permission-mode", "default"]);
  });

  test("claude model/effort use --model/--effort; bogus effort dropped", () => {
    expect(
      buildLaunchArgs({
        agentType: "claude",
        configuredArgs: "",
        permFlags: null,
        defaultFlags: null,
        modelAlias: "opus",
        requestedEffort: "high",
      }).binaryArgs,
    ).toEqual([
      "--permission-mode",
      "default",
      "--model",
      "opus",
      "--effort",
      "high",
    ]);
    expect(
      buildLaunchArgs({
        agentType: "claude",
        configuredArgs: "",
        permFlags: null,
        defaultFlags: null,
        modelAlias: "opus",
        requestedEffort: "bogus",
      }).binaryArgs,
    ).toEqual(["--permission-mode", "default", "--model", "opus"]);
  });

  test("gemini contributes only default-param flags (no model/effort/perm)", () => {
    expect(
      buildLaunchArgs({
        agentType: "gemini",
        configuredArgs: "",
        permFlags: "--ignored",
        defaultFlags: "--verbose",
        modelAlias: "opus",
        requestedEffort: "high",
      }).binaryArgs,
    ).toEqual(["--verbose"]);
  });

  test("cursor preserves configured args and the selected model", () => {
    expect(
      buildLaunchArgs({
        agentType: "cursor",
        configuredArgs: "--sandbox disabled",
        permFlags: null,
        defaultFlags: null,
        modelAlias: "gpt-5",
        requestedEffort: "high",
      }).binaryArgs,
    ).toEqual(["--sandbox", "disabled", "--model", "gpt-5"]);
  });

  test("opencode preserves the selected provider and model", () => {
    expect(
      buildLaunchArgs({
        agentType: "opencode",
        configuredArgs: "",
        permFlags: null,
        defaultFlags: null,
        modelAlias: "anthropic/claude-opus-4-5",
      }).binaryArgs,
    ).toEqual(["-m", "anthropic/claude-opus-4-5"]);
  });

  test("pi: passes configured args, ignores perm flags, takes --model/--thinking", () => {
    // configured agent_args.pi flow through (the bug: without a pi branch they were dropped)...
    expect(
      buildLaunchArgs({
        agentType: "pi",
        configuredArgs: "--yolo",
        permFlags: "--ignored",
        defaultFlags: null,
      }).binaryArgs,
    ).toEqual(["--yolo"]);
    // ...default-param flags still apply, and no perm flags are injected.
    expect(
      buildLaunchArgs({
        agentType: "pi",
        configuredArgs: "",
        permFlags: "--ignored",
        defaultFlags: "--verbose",
      }).binaryArgs,
    ).toEqual(["--verbose"]);
    // per-session model is the full provider/model id; pi's --thinking rides the
    // effort slot and only accepts pi's own levels.
    expect(
      buildLaunchArgs({
        agentType: "pi",
        configuredArgs: "",
        permFlags: null,
        defaultFlags: null,
        modelAlias: "openrouter/anthropic/claude-sonnet-5",
        requestedEffort: "xhigh",
      }).binaryArgs,
    ).toEqual([
      "--model",
      "openrouter/anthropic/claude-sonnet-5",
      "--thinking",
      "xhigh",
    ]);
    expect(
      buildLaunchArgs({
        agentType: "pi",
        configuredArgs: "",
        permFlags: null,
        defaultFlags: null,
        requestedEffort: "bogus",
      }).binaryArgs,
    ).toEqual([]);
  });

  test("grok preserves its model and supported reasoning effort", () => {
    expect(
      buildLaunchArgs({
        agentType: "grok",
        configuredArgs: "--verbose",
        permFlags: null,
        defaultFlags: null,
      }).binaryArgs,
    ).toEqual(["--verbose"]);
    // Model is the bare id (-m grok-4.6); effort is a launch flag.
    expect(
      buildLaunchArgs({
        agentType: "grok",
        configuredArgs: "",
        permFlags: null,
        defaultFlags: null,
        modelAlias: "grok-4.6",
        requestedEffort: "xhigh",
      }).binaryArgs,
    ).toEqual(["-m", "grok-4.6", "--reasoning-effort", "xhigh"]);
    // An effort outside GROK_EFFORT_LEVELS is dropped, never passed through.
    expect(
      buildLaunchArgs({
        agentType: "grok",
        configuredArgs: "",
        permFlags: null,
        defaultFlags: null,
        modelAlias: "grok-4.5",
        requestedEffort: "bogus",
      }).binaryArgs,
    ).toEqual(["-m", "grok-4.5"]);
  });

  test("muse preserves its model and supported reasoning effort", () => {
    expect(
      buildLaunchArgs({
        agentType: "muse",
        configuredArgs: "--verbose",
        permFlags: null,
        defaultFlags: null,
      }).binaryArgs,
    ).toEqual(["--verbose"]);
    // Model is the bare id (--model muse-spark-1.3-contributor); effort is a launch flag.
    expect(
      buildLaunchArgs({
        agentType: "muse",
        configuredArgs: "",
        permFlags: null,
        defaultFlags: null,
        modelAlias: "muse-spark-1.3-contributor",
        requestedEffort: "high",
      }).binaryArgs,
    ).toEqual([
      "--model",
      "muse-spark-1.3-contributor",
      "--reasoning-effort",
      "high",
    ]);
    // An effort outside MUSE_EFFORT_LEVELS is dropped, never passed through.
    expect(
      buildLaunchArgs({
        agentType: "muse",
        configuredArgs: "",
        permFlags: null,
        defaultFlags: null,
        modelAlias: "muse-spark-1.3-contributor",
        requestedEffort: "bogus",
      }).binaryArgs,
    ).toEqual(["--model", "muse-spark-1.3-contributor"]);
  });
});

const printBase = {
  configuredArgs: "",
  permFlags: null as string | null,
  defaultFlags: null as string | null,
  prompt: "do the thing",
};

describe("buildPrintArgs maps unified flags onto each client's native print mode", () => {
  test("claude: print arguments preserve model, effort and output format", () => {
    const { binaryArgs, ignored } = buildPrintArgs({
      ...printBase,
      agentType: "claude",
      permFlags: null,
      modelAlias: "opus",
      requestedEffort: "high",
      outputFormat: "json",
    });
    expect(binaryArgs).toEqual([
      "--permission-mode",
      "default",
      "--model",
      "opus",
      "--effort",
      "high",
      "--output-format",
      "json",
      "-p",
      "do the thing",
    ]);
    expect(ignored).toEqual([]);
  });

  test("claude: a fresh run takes the assigned session id; resume and continue keep theirs", () => {
    const base = {
      ...printBase,
      agentType: "claude" as const,
      assignedClaudeSessionId: "abc",
    };
    expect(buildPrintArgs(base).binaryArgs).toEqual([
      "--session-id",
      "abc",
      "--permission-mode",
      "default",
      "-p",
      "do the thing",
    ]);
    expect(
      buildPrintArgs({ ...base, resumeId: "old" }).binaryArgs,
    ).not.toContain("--session-id");
    expect(
      buildPrintArgs({ ...base, continueLast: true }).binaryArgs,
    ).not.toContain("--session-id");
    expect(
      buildPrintArgs({ ...base, configuredArgs: "--session-id mine" })
        .binaryArgs,
    ).toEqual([
      "--session-id",
      "mine",
      "--permission-mode",
      "default",
      "-p",
      "do the thing",
    ]);
  });

  test("grok: -p takes the prompt as its value", () => {
    const { binaryArgs } = buildPrintArgs({
      ...printBase,
      agentType: "grok",
      permFlags: null,
      modelAlias: "grok-4.6",
      requestedEffort: "high",
      outputFormat: "stream-json",
    });
    expect(binaryArgs).toEqual([
      "-m",
      "grok-4.6",
      "--reasoning-effort",
      "high",
      "--output-format",
      "streaming-json",
      "-p",
      "do the thing",
    ]);
  });

  test("codex: exec subcommand, resume is a nested subcommand, json is --json", () => {
    const { binaryArgs } = buildPrintArgs({
      ...printBase,
      agentType: "codex",
      permFlags: null,
      modelAlias: "gpt-5.6-sol",
      requestedEffort: "xhigh",
      outputFormat: "json",
      resumeId: "abc",
    });
    expect(binaryArgs).toEqual([
      "exec",
      "resume",
      "abc",
      "-m",
      "gpt-5.6-sol",
      "-c",
      "model_reasoning_effort=xhigh",
      "--json",
      "do the thing",
    ]);
  });

  test("opencode: run subcommand with --format json", () => {
    const { binaryArgs } = buildPrintArgs({
      ...printBase,
      agentType: "opencode",
      modelAlias: "anthropic/claude-sonnet-5",
      outputFormat: "json",
    });
    expect(binaryArgs).toEqual([
      "run",
      "-m",
      "anthropic/claude-sonnet-5",
      "--format",
      "json",
      "do the thing",
    ]);
  });

  test("muse: exec subcommand, --session-id resume, --model/--reasoning-effort, --json", () => {
    const { binaryArgs, ignored } = buildPrintArgs({
      ...printBase,
      agentType: "muse",
      permFlags: null,
      modelAlias: "muse-spark-1.3-contributor",
      requestedEffort: "high",
      outputFormat: "json",
      resumeId: "01a04000-4d49-70f3-88b4-316e8f48a5fb",
    });
    expect(binaryArgs).toEqual([
      "exec",
      "--session-id",
      "01a04000-4d49-70f3-88b4-316e8f48a5fb",
      "--model",
      "muse-spark-1.3-contributor",
      "--reasoning-effort",
      "high",
      "--json",
      "do the thing",
    ]);
    expect(ignored).toEqual([]);
  });

  test("cursor print mode trusts the checkout and preserves its model", () => {
    const { binaryArgs } = buildPrintArgs({
      ...printBase,
      agentType: "cursor",
      modelAlias: "sonnet-4",
    });
    expect(binaryArgs).toEqual([
      "--trust",
      "--model",
      "sonnet-4",
      "-p",
      "do the thing",
    ]);
  });

  test("cursor --permission-mode default skips auto-approve", () => {
    const { binaryArgs } = buildPrintArgs({
      ...printBase,
      agentType: "cursor",
      autoApprove: false,
    });
    expect(binaryArgs).toEqual(["--trust", "-p", "do the thing"]);
  });

  test("pi: -p positional, --mode json, --thinking from effort", () => {
    const { binaryArgs } = buildPrintArgs({
      ...printBase,
      agentType: "pi",
      modelAlias: "openrouter/anthropic/claude-sonnet-5",
      requestedEffort: "xhigh",
      outputFormat: "json",
    });
    expect(binaryArgs).toEqual([
      "--model",
      "openrouter/anthropic/claude-sonnet-5",
      "--thinking",
      "xhigh",
      "--mode",
      "json",
      "-p",
      "do the thing",
    ]);
  });

  test("gemini: -p takes the prompt as its value", () => {
    const { binaryArgs } = buildPrintArgs({
      ...printBase,
      agentType: "gemini",
      modelAlias: "gemini-2.5-pro",
    });
    expect(binaryArgs).toEqual([
      "--model",
      "gemini-2.5-pro",
      "-p",
      "do the thing",
    ]);
  });

  test("unsupported flags are listed in ignored, not passed through", () => {
    const { binaryArgs, ignored } = buildPrintArgs({
      ...printBase,
      agentType: "codex",
      maxTurns: 8,
      systemPrompt: "be brief",
      jsonSchema: "{}",
      bare: true,
    });
    expect(binaryArgs).not.toContain("--max-turns");
    expect(binaryArgs).not.toContain("--bare");
    expect(ignored).toEqual([
      "--max-turns",
      "--system-prompt",
      "--json-schema",
      "--bare",
    ]);
  });

  test("continue maps to --continue, except codex exec resume --last", () => {
    expect(
      buildPrintArgs({
        ...printBase,
        agentType: "claude",
        continueLast: true,
        permFlags: null,
      }).binaryArgs,
    ).toEqual([
      "--continue",
      "--permission-mode",
      "default",
      "-p",
      "do the thing",
    ]);
    expect(
      buildPrintArgs({ ...printBase, agentType: "codex", continueLast: true })
        .binaryArgs,
    ).toEqual(["exec", "resume", "--last", "do the thing"]);
    expect(
      buildPrintArgs({
        ...printBase,
        agentType: "opencode",
        continueLast: true,
      }).binaryArgs,
    ).toEqual(["run", "--continue", "do the thing"]);
  });

  test("claude preserves --max-turns, --json-schema and --system-prompt", () => {
    const { binaryArgs, ignored } = buildPrintArgs({
      ...printBase,
      agentType: "claude",
      permFlags: null,
      maxTurns: 4,
      systemPrompt: "be brief",
      jsonSchema: '{"type":"object"}',
    });
    expect(binaryArgs).toEqual([
      "--permission-mode",
      "default",
      "--max-turns",
      "4",
      "--system-prompt",
      "be brief",
      "--json-schema",
      '{"type":"object"}',
      "-p",
      "do the thing",
    ]);
    expect(ignored).toEqual([]);
  });
});

describe("print helpers", () => {
  test("resolvePrintModelAlias maps picker keys and passes raw ids through", () => {
    expect(resolvePrintModelAlias("claude", "opus")).toBe("opus");
    expect(resolvePrintModelAlias("claude", "default")).toBeUndefined();
    expect(resolvePrintModelAlias("claude", undefined)).toBeUndefined();
    expect(resolvePrintModelAlias("grok", "grok-4.6")).toBe("grok-4.6");
    expect(resolvePrintModelAlias("claude", "some-raw-id")).toBe("some-raw-id");
  });

  test("formatPrintCommand quotes args that need it", () => {
    expect(formatPrintCommand("claude", ["-p", "do the thing"])).toBe(
      "claude -p 'do the thing'",
    );
    expect(formatPrintCommand("grok", ["-m", "grok-4.6", "-p", "hi"])).toBe(
      "grok -m grok-4.6 -p hi",
    );
  });
});

const forbiddenFlags = [
  [
    "F1",
    "claude",
    [
      "--dangerously-skip-permissions",
      "--allow-dangerously-skip-permissions",
      "--permission-mode",
      "--permission-prompt-tool",
      "--setting-sources",
      "--settings",
      "--bare",
      "--allowedTools",
      "--allowed-tools",
    ],
  ],
  [
    "F2",
    "codex",
    [
      "--dangerously-bypass-approvals-and-sandbox",
      "--yolo",
      "--full-auto",
      "-a",
      "--ask-for-approval",
      "-s",
      "--sandbox",
      "-c",
      "--config",
      "-p",
      "--profile",
      "--approve-for-me",
      "--search",
      "--enable",
      "--disable",
    ],
  ],
  ["F3", "grok", ["--always-approve", "--permission-mode"]],
  ["F4", "cursor", ["--force", "-f", "--yolo"]],
  ["F4", "gemini", ["--yolo", "-y", "--approval-mode"]],
  ["F4", "opencode", ["--auto"]],
  ["F4", "muse", ["--yolo", "--disable-approval", "--approval-mode"]],
  ["F4", "antigravity", ["--dangerously-skip-permissions", "--mode"]],
] as const;
for (const [cell, agent, flags] of forbiddenFlags) {
  test.each(flags.map((flag) => [flag]))(
    `${cell} ${agent} refuses %s`,
    (flag) => {
      expect(() =>
        assertApprovalLaunchFlags(agent, [flag], "configured arguments"),
      ).toThrow(
        `${flag} in configured arguments is not allowed under the approval policy.`,
      );
    },
  );
}

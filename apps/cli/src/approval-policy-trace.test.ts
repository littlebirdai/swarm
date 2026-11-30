import { describe, expect, test } from "bun:test";
import {
  type ApprovalLevel,
  toCodexApprovalPolicy,
} from "@codecast/policy/approval-policy";
import { sdkQueryOptions } from "./claudeSdk/options.js";
import { codexPromptHandlers } from "./codex-prompt-cards.js";
import {
  clampCodexLaunchPermissions,
  codexResumeParams,
} from "./codexTurnRecovery.js";
import { ownedClaudePermissionMode } from "./execution/claude-owned-profile.js";
import {
  codexPermissionsFromArgs,
  getPermissionFlags,
  permissionFlagsForMode,
} from "./launchCommand.js";
import { settlePermission } from "./permissionHandler.js";
import { combineClaudeResumeFlags } from "./resumeCommand.js";
import type { SyncService } from "./syncService.js";
import { strictStub } from "./test-helpers/strictStub.js";

const LEVELS: ApprovalLevel[] = [
  "always_allow",
  "agent_decides",
  "always_ask",
  "never",
];

describe("before: launch modes with no stored permission mode", () => {
  test("every agent but gemini, opencode and pi launches in a mode that skips approval", () => {
    expect({
      claude: getPermissionFlags("claude", null),
      codex: getPermissionFlags("codex", null),
      grok: getPermissionFlags("grok", null),
      muse: getPermissionFlags("muse", null),
      cursor: getPermissionFlags("cursor", null),
      antigravity: getPermissionFlags("antigravity", null),
      gemini: getPermissionFlags("gemini", null),
      opencode: getPermissionFlags("opencode", null),
      pi: getPermissionFlags("pi", null),
    }).toEqual({
      claude: "--permission-mode bypassPermissions",
      codex: "--dangerously-bypass-approvals-and-sandbox",
      grok: "--permission-mode bypassPermissions",
      muse: "--yolo",
      cursor: "--force",
      antigravity: "--dangerously-skip-permissions",
      gemini: null,
      opencode: null,
      pi: null,
    });
  });

  test("cast exec's bypass mode skips approval for Claude and Codex", () => {
    expect({
      claude: permissionFlagsForMode("claude", "bypass", ""),
      codex: permissionFlagsForMode("codex", "bypass", ""),
    }).toEqual({
      claude: "--permission-mode bypassPermissions",
      codex: "--dangerously-bypass-approvals-and-sandbox",
    });
  });

  test("the Codex app-server launch keeps approvalPolicy never for every level except never", () => {
    const defaults = codexPermissionsFromArgs([
      "--dangerously-bypass-approvals-and-sandbox",
    ]);
    expect(defaults).toEqual({
      approvalPolicy: "never",
      sandbox: "danger-full-access",
    });
    expect(
      Object.fromEntries(
        LEVELS.map((level) => [
          level,
          clampCodexLaunchPermissions(level, defaults).approvalPolicy,
        ]),
      ),
    ).toEqual({
      always_allow: "never",
      agent_decides: "never",
      always_ask: "never",
      never: "untrusted",
    });
  });

  test("the owned Codex level maps always_allow to never and agent_decides to on-request", () => {
    expect(
      Object.fromEntries(
        LEVELS.map((level) => [level, toCodexApprovalPolicy(level)]),
      ),
    ).toEqual({
      always_allow: "never",
      agent_decides: "on-request",
      always_ask: "untrusted",
      never: "untrusted",
    });
  });

  test("the Claude SDK backend launches bypass and loads every local settings source", () => {
    const options = sdkQueryOptions(
      {
        conversationId: "conv-1",
        sessionId: "11111111-1111-4111-8111-111111111111",
        resume: false,
        cwd: "/repo",
        executable: "/bin/claude",
        args: (getPermissionFlags("claude", null) ?? "").split(" "),
        env: {},
      },
      {},
    );
    expect(options.permissionMode).toBe("bypassPermissions");
    expect("settingSources" in options).toBe(false);
  });

  test("the owned Claude profile keeps the bypass mode it was launched with", () => {
    expect(
      ownedClaudePermissionMode(["--permission-mode", "bypassPermissions"]),
    ).toBe("bypassPermissions");
  });
});

describe("before: resume reuses what the first launch chose", () => {
  test("a Claude resume of a bypass transcript adds the skip flag", () => {
    expect(
      combineClaudeResumeFlags(
        "",
        "--allow-dangerously-skip-permissions",
        true,
      ),
    ).toBe("--dangerously-skip-permissions");
  });

  test("a Codex resume keeps the recorded approval policy when the stored level was always_allow", () => {
    expect(
      codexResumeParams(
        {
          threadId: "thread-1",
          updatedAt: 1,
          cwd: "/repo",
          approvalPolicy: "never",
          policyLevel: "always_allow",
          sandbox: "danger-full-access",
        },
        "never",
      ),
    ).toMatchObject({ approvalPolicy: "never" });
  });
});

describe("before: machine decision paths", () => {
  const request = {
    method: "item/commandExecution/requestApproval" as const,
    params: { command: "rm -rf /tmp/x", cwd: "/repo" },
  };

  test("legacy Codex approves a request for an unknown thread without a lookup", async () => {
    const sync = strictStub<SyncService>("sync", {});
    const handlers = codexPromptHandlers(
      sync,
      () => undefined,
      () => {},
      () => {},
      () => {},
    );
    expect(await handlers.onApproval!("thread-x", request as never)).toBe(true);
  });

  test("legacy Codex declines on a stored never level even when the server now allows", async () => {
    const sync = strictStub<SyncService>("sync", {});
    const handlers = codexPromptHandlers(
      sync,
      () => ({ conversationId: "conv-1", cwd: "/repo", policyLevel: "never" }),
      () => {},
      () => {},
      () => {},
    );
    expect(await handlers.onApproval!("thread-1", request as never)).toBe(
      false,
    );
  });

  test("legacy Codex declines when the lookup fails", async () => {
    const sync = strictStub<SyncService>("sync", {
      checkPermission: async () => {
        throw new Error("network down");
      },
    });
    const handlers = codexPromptHandlers(
      sync,
      () => ({ conversationId: "conv-1", cwd: "/repo" }),
      () => {},
      () => {},
      () => {},
    );
    expect(await handlers.onApproval!("thread-1", request as never)).toBe(
      false,
    );
  });

  test("the Claude hook and SDK backend turn a lookup error into an open card", async () => {
    const sync = strictStub<SyncService>("sync", {
      checkPermission: async () => {
        throw new Error("network down");
      },
    });
    expect(
      await settlePermission(
        sync,
        "conv-1",
        {
          permission: "bash",
          patterns: ["rm -rf /tmp/x"],
          always: [],
        },
        () => {},
      ),
    ).toBeNull();
  });
});

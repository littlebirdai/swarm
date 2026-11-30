import { expect, test } from "bun:test";
import type { AgentClientId } from "@codecast/agent-clients/agentClients";
import { sdkQueryOptions } from "./claudeSdk/options.js";
import { sharedCodexApproval } from "./execution/shared-codex-approval.js";
import { decideCodexPrompt } from "./execution/approval-decision-client.js";
import {
  assertApprovalLaunchFlags,
  getPermissionFlags,
  permissionFlagsForMode,
} from "./launchCommand.js";
import type { SyncService } from "./syncService.js";
import { strictStub } from "./test-helpers/strictStub.js";

test.each([
  ["F1", "claude", "--dangerously-skip-permissions"],
  ["F2", "codex", "--sandbox=danger-full-access"],
  ["F3", "grok", "--always-approve"],
  ["F4", "cursor", "--force"],
] satisfies Array<[string, AgentClientId, string]>)(
  "%s rejects %s flag %s",
  (_id, agent, flag) => {
    expect(() =>
      assertApprovalLaunchFlags(agent, [flag], "launch arguments"),
    ).toThrow(flag.split("=")[0]);
    expect(() =>
      assertApprovalLaunchFlags(agent, ["--", flag], "launch arguments"),
    ).not.toThrow();
  },
);

test("L1 starts Claude and its SDK with the controlled default mode", () => {
  expect(getPermissionFlags("claude")).toBe("--permission-mode default");
  expect(() => permissionFlagsForMode("claude", "bypass", "")).toThrow(
    "--permission-mode",
  );
  const options = sdkQueryOptions(
    {
      conversationId: "conversation",
      sessionId: "11111111-1111-4111-8111-111111111111",
      resume: false,
      cwd: process.cwd(),
      executable: "/bin/claude",
      args: [],
      env: {},
    },
    {},
  );
  expect(options.permissionMode).toBe("default");
  expect(options.settingSources).toEqual([]);
});

test("G2 denies a provider prompt when the server lookup fails", async () => {
  const sync = strictStub<SyncService>("sync", {
    getApiToken: () => "token",
    getClient: () => {
      throw new Error("network down");
    },
  });
  const result = await decideCodexPrompt(
    sync,
    {
      method: "item/permissions/requestApproval",
      params: {},
      requestKey: "request",
      promptId: "prompt",
      summary: "Permission profile",
      filePaths: [],
    },
    {
      conversationId: "conversation",
      run: 1,
      turn: "turn",
      fencingToken: "fence",
    },
    { cwd: process.cwd() },
  );
  expect(result).toEqual({ answer: { type: "deny" } });
});

test("G4 declines a Codex request from an unknown thread without a lookup", async () => {
  const approval = await sharedCodexApproval(
    strictStub<SyncService>("sync", {}),
    () => undefined,
  );
  try {
    expect(
      await approval.policy.answer(
        {
          id: 1,
          method: "item/commandExecution/requestApproval",
          params: {},
        },
        {
          threadId: "unmapped-thread",
          paths: [],
          signal: new AbortController().signal,
        },
      ),
    ).toEqual({ type: "deny" });
  } finally {
    approval.close();
  }
});

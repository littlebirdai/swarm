import { expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import type { AgentClientId } from "@codecast/agent-clients/agentClients";
import { sdkQueryOptions } from "./claudeSdk/options.js";
import { sharedCodexApproval } from "./execution/shared-codex-approval.js";
import {
  decideCodexPrompt,
  registerUnfencedApproval,
} from "./execution/approval-decision-client.js";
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

test.each([
  ["V8", "catches up after a reconnect and delivers the settled card once"],
  ["G11", "cancels a card when its provider abandons the wait"],
] as const)("%s %s", async (cell) => {
  const card = {
    _id: "card",
    run_id: "run",
    request_key: "request",
    status: "pending",
  };
  let settled = false;
  let cancelled = 0;
  let subscriptionClosed = 0;
  let connectionClosed = 0;
  let connect!: (state: {
    isWebSocketConnected: boolean;
    connectionCount: number;
  }) => void;
  const sync = strictStub<SyncService>("approval sync", {
    getApiToken: () => "token",
    getClient: () =>
      strictStub<ReturnType<SyncService["getClient"]>>("approval query", {
        async mutation(reference, ..._args) {
          if (
            getFunctionName(reference) === "permissions:cancelPermissionRequest"
          ) {
            cancelled++;
            return true as never;
          }
          return {
            status: "registered",
            conversation_id: "approval-conversation",
            run_id: "run",
          } as never;
        },
        async query() {
          return [
            settled
              ? { ...card, status: "approved", answer: { type: "allow" } }
              : card,
          ] as never;
        },
      }),
    getSubscriptionClient: () =>
      strictStub<ReturnType<SyncService["getSubscriptionClient"]>>(
        "approval subscription",
        {
          onUpdate(_query, _args, receive) {
            receive([] as never);
            return (() => {
              subscriptionClosed++;
            }) as never;
          },
          subscribeToConnectionState(callback) {
            connect = (state) => callback(state as never);
            return () => {
              connectionClosed++;
            };
          },
        },
      ),
  });
  const run = await registerUnfencedApproval(sync, {
    agent: "claude",
    cwd: process.cwd(),
    session_id: "provider",
    unattended: false,
    channel: "structured",
    launch: {},
    fork: false,
  });
  const controller = new AbortController();
  try {
    const answer = run.wait(card._id, controller.signal);
    await Promise.resolve();
    expect(subscriptionClosed).toBe(0);
    if (cell === "V8") {
      settled = true;
      connect({ isWebSocketConnected: true, connectionCount: 2 });
      await expect(answer).resolves.toEqual({ type: "allow" });
      connect({ isWebSocketConnected: true, connectionCount: 3 });
      expect(cancelled).toBe(0);
    } else {
      controller.abort();
      await expect(answer).resolves.toBeUndefined();
      expect(cancelled).toBe(1);
    }
    expect(subscriptionClosed).toBe(1);
    expect(connectionClosed).toBe(1);
  } finally {
    controller.abort();
    await run.end();
  }
});

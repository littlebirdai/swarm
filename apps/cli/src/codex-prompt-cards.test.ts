import { describe, expect, test } from "bun:test";
import { codexPromptHandlers } from "./codex-prompt-cards.js";
import type { SyncService } from "./syncService.js";

function makeSync(
  checkResult: {
    action: "allow" | "deny" | "ask";
    reason?: string;
    message?: string;
  },
  cardDecision: { status: "approved" | "denied" } = { status: "denied" },
) {
  const calls: string[] = [];
  const sync = {
    checkPermission: async () => {
      calls.push("check");
      return checkResult;
    },
    createPermissionRequest: async () => {
      calls.push("create");
      return "perm-1";
    },
    getPermissionDecision: async () => {
      calls.push("decision");
      return cardDecision;
    },
    cancelPermissionRequest: async () => {
      calls.push("cancel");
    },
    createSessionNotification: async () => {
      calls.push("notify");
    },
  } as unknown as SyncService;
  return { sync, calls };
}

const approval = {
  method: "item/commandExecution/requestApproval" as const,
  params: { command: "rm -rf /tmp/x", cwd: "/repo" },
};

describe("codexPromptHandlers approval policy enforcement", () => {
  test("declines immediately when policyLevel is never", async () => {
    const { sync, calls } = makeSync({ action: "allow" });
    const handlers = codexPromptHandlers(
      sync,
      () => ({
        conversationId: "conv-1",
        cwd: "/repo",
        approvalPolicy: "untrusted",
        policyLevel: "never",
      }),
      () => {},
      () => {},
      () => {},
    );
    expect(await handlers.onApproval!("thread-1", approval as never)).toBe(
      false,
    );
    expect(calls).toEqual([]);
  });

  test("declines under always_allow when server denies with policy or unattended reason", async () => {
    for (const reason of ["policy", "unattended", "rule"] as const) {
      const { sync, calls } = makeSync({
        action: "deny",
        reason,
        message: "refused",
      });
      const handlers = codexPromptHandlers(
        sync,
        () => ({
          conversationId: "conv-1",
          cwd: "/repo",
          approvalPolicy: "never",
          policyLevel: "always_allow",
        }),
        () => {},
        () => {},
        () => {},
      );
      expect(await handlers.onApproval!("thread-1", approval as never)).toBe(
        false,
      );
      expect(calls).toEqual(["check"]);
    }
  });

  test("escalates to permission card with prechecked when server asks under policyLevel always_allow", async () => {
    const { sync, calls } = makeSync({ action: "ask" }, { status: "denied" });
    const handlers = codexPromptHandlers(
      sync,
      () => ({
        conversationId: "conv-1",
        cwd: "/repo",
        approvalPolicy: "never",
        policyLevel: "always_allow",
      }),
      () => {},
      () => {},
      () => {},
    );
    expect(await handlers.onApproval!("thread-1", approval as never)).toBe(
      false,
    );
    expect(calls).toEqual(["check", "create", "decision"]);
  });

  test("approves without opening a card when server allows under always_allow", async () => {
    const { sync, calls } = makeSync({ action: "allow" });
    const handlers = codexPromptHandlers(
      sync,
      () => ({
        conversationId: "conv-1",
        cwd: "/repo",
        approvalPolicy: "never",
        policyLevel: "always_allow",
      }),
      () => {},
      () => {},
      () => {},
    );
    expect(await handlers.onApproval!("thread-1", approval as never)).toBe(
      true,
    );
    expect(calls).toEqual(["check"]);
  });

  test("declines when server permission check fails or returns null", async () => {
    const throwingSync = {
      checkPermission: async () => {
        throw new Error("network down");
      },
    } as unknown as SyncService;
    const handlers = codexPromptHandlers(
      throwingSync,
      () => ({
        conversationId: "conv-1",
        cwd: "/repo",
        approvalPolicy: "never",
        policyLevel: "always_allow",
      }),
      () => {},
      () => {},
      () => {},
    );
    expect(await handlers.onApproval!("thread-1", approval as never)).toBe(
      false,
    );
  });

  test("declines when permission card times out, is cancelled, or errors", async () => {
    const cancelledSync = {
      checkPermission: async () => ({ action: "ask" }),
      createPermissionRequest: async () => "perm-1",
      getPermissionDecision: async () => ({ status: "cancelled" }),
      cancelPermissionRequest: async () => {},
    } as unknown as SyncService;
    const cancelledHandlers = codexPromptHandlers(
      cancelledSync,
      () => ({
        conversationId: "conv-1",
        cwd: "/repo",
        approvalPolicy: "on-request",
        policyLevel: "always_ask",
      }),
      () => {},
      () => {},
      () => {},
    );
    expect(
      await cancelledHandlers.onApproval!("thread-1", approval as never),
    ).toBe(false);

    const failingCardSync = {
      checkPermission: async () => ({ action: "ask" }),
      createPermissionRequest: async () => {
        throw new Error("card create failed");
      },
    } as unknown as SyncService;
    const failingHandlers = codexPromptHandlers(
      failingCardSync,
      () => ({
        conversationId: "conv-1",
        cwd: "/repo",
        approvalPolicy: "on-request",
        policyLevel: "always_ask",
      }),
      () => {},
      () => {},
      () => {},
    );
    expect(
      await failingHandlers.onApproval!("thread-1", approval as never),
    ).toBe(false);
  });
});

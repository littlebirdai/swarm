import { describe, expect, test } from "bun:test";
import type { Config } from "../config/types.js";
import { AccountLifecycleGate } from "../accountLifecycleGate.js";
import { restartFleetParkedConversation } from "../daemon.js";
import { strictStub } from "../test-helpers/strictStub.js";
import { handleCloudCommand } from "./cloud.js";
import type { CommandOutcome, DaemonCommandDeps } from "./dependencies.js";
import { executeRemoteCommand } from "./dispatch.js";
import { handleSessionLifecycleCommand } from "./session-lifecycle.js";
import { switchAccount } from "./switch-account.js";

describe("teardown error propagation", () => {
  test("quiesce_session and release_session surface stopLocalSessionBackends failures", async () => {
    const logs: string[] = [];
    const cleared: Array<string | undefined> = [];
    const deps = strictStub<DaemonCommandDeps>("daemon", {
      readConversationCache: () => ({}),
      buildReverseConversationCache: () => ({}),
      sessionProcessesOutsideTree: async () => [],
      tmuxSessionsCreatedBy: async () => [],
      stopSessionProcessesOutsideTree: async () => [],
      resumeSessionCache: new Map(),
      startedSessionTmux: new Map(),
      currentAgentStatus: () => undefined,
      turnCompletedAtFor: () => undefined,
      syncServiceRef: null,
      readConfig: () => ({ device_id: "dev_1" }) as Config,
      log: (msg) => logs.push(msg),
      stopLocalSessionBackends: async () => {
        throw new Error("stopLocal boom");
      },
      clearConversationDeliveryAndResumeState: async (convId) => {
        cleared.push(convId);
      },
    });

    const quiesceOutcome: CommandOutcome = {};
    await handleSessionLifecycleCommand(
      deps,
      quiesceOutcome,
      "quiesce_session",
      JSON.stringify({
        conversation_id: "conv_q",
        session_id: "sess_q",
      }),
    );
    expect(quiesceOutcome.error).toContain("stopLocal boom");
    expect(quiesceOutcome.result).toBeUndefined();

    const releaseOutcome: CommandOutcome = {};
    await handleSessionLifecycleCommand(
      deps,
      releaseOutcome,
      "release_session",
      JSON.stringify({
        conversation_id: "conv_r",
        session_id: "sess_r",
      }),
    );
    expect(releaseOutcome.error).toContain("stopLocal boom");
    expect(releaseOutcome.result).toBeUndefined();
    expect(cleared).toEqual(["conv_q", "conv_r"]);
  });

  test("move_to_device logs and reports stopLocalSessionBackends failures", async () => {
    const logs: string[] = [];
    const deps = strictStub<DaemonCommandDeps>("daemon", {
      copyShutdown: new AbortController().signal,
      runCastCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
      stopLocalSessionBackends: async () => {
        throw new Error("local stop failed");
      },
      clearConversationDeliveryAndResumeState: async () => {},
      log: (msg) => logs.push(msg),
    });

    const outcome: CommandOutcome = {};
    await handleCloudCommand(
      deps,
      outcome,
      "move_to_device",
      JSON.stringify({
        conversation_id: "conv_move",
        session_id: "sess_move",
        to_device_id: "dev_remote",
      }),
    );
    expect(outcome.error).toContain("local stop failed");
    expect(outcome.result).toBeUndefined();
    expect(
      logs.some(
        (l) => l.includes("[MOVE] ERROR") && l.includes("local stop failed"),
      ),
    ).toBe(true);
  });

  test("switchAccount excludes conversations with out.error from sendContinue and sets commandOutcome.error", async () => {
    const logs: string[] = [];
    const continuedIds: string[] = [];
    const deps = strictStub<DaemonCommandDeps>("daemon", {
      FLEET_REREAD_WAIT_MS: 0,
      SWITCH_CONTINUE_SPACING_MS: 20000,
      accountLifecycleGate: new AccountLifecycleGate(),
      readConversationCache: () => ({}),
      buildReverseConversationCache: () => ({}),
      findSessionProcess: async () => null,
      killConversationBackends: async (convId) =>
        convId === "conv_bad"
          ? { error: "teardown timed out" }
          : { result: "killed_tmux" },
      log: (msg) => logs.push(msg),
      maintainCcUsageSnapshots: async () => {},
      pushCredentialToRemoteHosts: async () => {},
      sendHeartbeat: async () => {},
      pacedAccountRevive: null,
      syncServiceRef: {
        restartOwnedSessionForAccount: async () => false,
        enqueueUserMessage: async (convId: string) => {
          continuedIds.push(convId);
        },
      } as never,
    });

    const outcome: CommandOutcome = {};
    await switchAccount(
      deps,
      outcome,
      "cmd_sw",
      undefined,
      [],
      ["conv_bad", "conv_ok"],
      { conv_bad: "sess_bad", conv_ok: "sess_ok" },
      true,
      {},
    );
    expect(continuedIds).toEqual(["conv_ok"]);
    expect(outcome.error).toContain("teardown timed out");
    expect(outcome.result).toBeUndefined();
    expect(
      logs.some(
        (l) =>
          l.includes("Teardown failed") && l.includes("teardown timed out"),
      ),
    ).toBe(true);
  });

  test("non-owner kill_session with failing local sweep clears state, discards claim, and returns without running local kill", async () => {
    const logs: string[] = [];
    const cleared: Array<string | undefined> = [];
    const discarded: string[] = [];
    let localKillCalled = false;
    const deps = strictStub<DaemonCommandDeps>("daemon", {
      syncServiceRef: {
        getConversationOwnerInfo: async () => ({
          ownerDeviceId: "dev_other",
          ownedByLocal: false,
          ownerIsRemote: false,
        }),
      } as never,
      ownedByAnotherDevice: () => true,
      killLocalPanesForConversation: async () => {
        localKillCalled = false;
        throw new Error("pane sweep bus error");
      },
      clearConversationDeliveryAndResumeState: async (convId) => {
        cleared.push(convId);
      },
      discardPrimedClaim: (cmdId) => {
        discarded.push(cmdId);
      },
      takePrimedClaim: async () => {
        localKillCalled = true;
        return null;
      },
      log: (msg) => logs.push(msg),
    });

    await executeRemoteCommand(
      deps,
      "cmd_kill_non_owner",
      "kill_session",
      {
        convex_url: "https://example.convex.cloud",
        auth_token: "tok",
      } as Config,
      JSON.stringify({
        conversation_id: "conv_remote_owned",
        session_id: "sess_1",
      }),
    );
    expect(localKillCalled).toBe(false);
    expect(cleared).toEqual(["conv_remote_owned"]);
    expect(discarded).toEqual(["cmd_kill_non_owner"]);
    expect(logs.some((l) => l.includes("pane sweep bus error"))).toBe(true);
  });

  test("fleet credential recovery re-pends continue when teardown returns an error or rejects", async () => {
    const events: string[] = [];
    const logs: string[] = [];

    const outErrProceed = await restartFleetParkedConversation({
      conversationId: "conv_fleet_err",
      messageId: "msg_1",
      retryCount: 2,
      messageContent: "continue",
      killConversationBackends: async () => ({ error: "teardown busy" }),
      clearDedup: (id) => events.push(`dedup:${id}`),
      releaseInFlight: () => events.push("release"),
      scheduleRetry: (id, count, conv, content) =>
        events.push(`retry:${id}:${count}:${conv}:${content}`),
      log: (msg) => logs.push(msg),
    });
    expect(outErrProceed).toBe(false);
    expect(events).toEqual([
      "dedup:msg_1",
      "release",
      "retry:msg_1:2:conv_fleet_err:continue",
    ]);
    expect(logs.some((l) => l.includes("teardown busy"))).toBe(true);

    events.length = 0;
    logs.length = 0;
    const rejectProceed = await restartFleetParkedConversation({
      conversationId: "conv_fleet_throw",
      messageId: "msg_2",
      retryCount: 1,
      messageContent: "continue",
      killConversationBackends: async () => {
        throw new Error("teardown crashed");
      },
      clearDedup: (id) => events.push(`dedup:${id}`),
      releaseInFlight: () => events.push("release"),
      scheduleRetry: (id, count, conv, content) =>
        events.push(`retry:${id}:${count}:${conv}:${content}`),
      log: (msg) => logs.push(msg),
    });
    expect(rejectProceed).toBe(false);
    expect(events).toEqual([
      "dedup:msg_2",
      "release",
      "retry:msg_2:1:conv_fleet_throw:continue",
    ]);
    expect(logs.some((l) => l.includes("teardown crashed"))).toBe(true);
  });
});

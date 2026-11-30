import { expect, test } from "bun:test";
import {
  FENCED_EXECUTION_PROTOCOL_VERSION,
  FENCED_RUNTIME_CAPABILITIES,
} from "@codecast/agent-clients/executionBinding";
import { api } from "./_generated/api";
import {
  edgePromptFixture,
  installEdgePromptTestClock,
} from "../test-helpers/edge-prompt.testkit";
import { boot, machine } from "../test-helpers/run-lease.testkit";

installEdgePromptTestClock();

test("listExecutionWork wakes with pendingPromptAnswerId on answerPrompt and clears it on commands.result", async () => {
  const f = await edgePromptFixture("permission");
  await f.t.mutation(api.executionBindings.registerExecutionDaemonBoot, {
    owner_device_id: machine,
    daemon_boot_id: boot,
    owned_agents: ["codex", "claude"],
    api_token: f.bearer,
  });

  const workArgs = {
    owner_device_id: machine,
    daemon_boot_id: boot,
    protocol_version: FENCED_EXECUTION_PROTOCOL_VERSION,
    capabilities: [...FENCED_RUNTIME_CAPABILITIES],
    owned_agents: ["codex", "claude"] as ("codex" | "claude")[],
    api_token: f.bearer,
  };

  const before = await f.t.query(
    api.executionBindings.listExecutionWork,
    workArgs,
  );
  expect(before).toHaveLength(1);
  expect(before[0]?.pendingPromptAnswerId).toBeUndefined();

  const commandId = await f.answer({ behavior: "allow" });
  const afterAnswer = await f.t.query(
    api.executionBindings.listExecutionWork,
    workArgs,
  );
  expect(afterAnswer).toHaveLength(1);
  expect(afterAnswer[0]?.pendingPromptAnswerId).toBe(String(commandId));

  const ack = await f.post("commands.result", {
    v: 1,
    machine,
    boot,
    command_id: commandId,
    claim: {
      session: f.conversation,
      run: 1,
      fencing_token: f.lease.fencing_token,
    },
    outcome: "completed",
    output: { status: "applied" },
  });
  expect(ack.status).toBe(200);
  expect(await ack.json()).toEqual({ v: 1, status: "recorded" });

  const afterSettle = await f.t.query(
    api.executionBindings.listExecutionWork,
    workArgs,
  );
  expect(afterSettle).toHaveLength(1);
  expect(afterSettle[0]?.pendingPromptAnswerId).toBeUndefined();
});

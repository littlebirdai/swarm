import { expect, test } from "bun:test";
import {
  FENCED_RUNTIME_CAPABILITIES,
  type ReadyBinding,
} from "@codecast/agent-clients/executionBinding";
import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import {
  claudeCheckpointOf,
  claudeOwnedProfile,
  ownedClaudeCommand,
  ownedClaudePermissionMode,
} from "./claude-owned-profile.js";
import type { RuntimeStartRequest } from "./types.js";

const request: RuntimeStartRequest = {
  target: {
    conversationId: "conversation",
    epoch: 1,
    projectPath: "/fixture",
    requestedAgent: "claude",
    transport: "sdk",
  },
  ownerDeviceId: "device",
  daemonBootId: "boot",
  protocolVersion: 1,
  operationId: "start",
  requiredCapabilities: [
    ...FENCED_RUNTIME_CAPABILITIES,
    STEER_BATON_CAPABILITY,
  ],
  configuration: { revision: 1, model: "opus" },
  trigger: "start-session",
};

const bound: string[] = [];

function profile(transcripts: Set<string>) {
  return claudeOwnedProfile({
    command: () => ["claude"],
    versionCommand: () => ["claude", "--version"],
    versionTimeoutMs: 1_000,
    permissionMode: () => "default",
    hasTranscript: (id) => transcripts.has(id),
    bindTranscript: async (conversationId, sessionId, cwd) => {
      bound.push(`${conversationId}:${sessionId}:${cwd}`);
    },
  });
}

async function readyBinding(transcripts: Set<string>): Promise<ReadyBinding> {
  const started = await profile(transcripts).start(request, () => {
    throw new Error("a Claude start opens no process");
  });
  if (started.result.state !== "started") throw new Error("not started");
  const { handle } = started.result;
  return {
    conversationId: "conversation",
    epoch: 1,
    requestedAgent: "claude",
    actualAgent: handle.actualAgent,
    transport: handle.transport,
    handle: handle.handle,
    runtimeId: handle.runtimeId,
    ownerDeviceId: "device",
    daemonBootId: "boot",
    operationId: "start",
    appliedConfigurationRevision: 1,
    protocolVersion: 1,
    capabilities: handle.capabilities,
  };
}

test("a Claude session without a transcript reopens as a start with the same session id", async () => {
  const transcripts = new Set<string>();
  const binding = await readyBinding(transcripts);
  expect(await profile(transcripts).reopen(binding, request)).toEqual({
    checkpoint: binding.runtimeId,
    resume: false,
    options: {
      sessionId: binding.runtimeId,
      permissionMode: "default",
      model: "opus",
    },
  });
  expect(bound.at(-1)).toBe(`conversation:${binding.runtimeId}:/fixture`);
  transcripts.add(binding.runtimeId);
  expect(await profile(transcripts).reopen(binding, request)).toEqual({
    checkpoint: binding.runtimeId,
    resume: true,
    options: { permissionMode: "default", model: "opus" },
  });
});

test("a Claude checkpoint must name the binding's session and a known mode", async () => {
  const binding = await readyBinding(new Set());
  expect(claudeCheckpointOf(binding).sessionId).toBe(binding.runtimeId);
  for (const handle of [
    binding.handle.replace(binding.runtimeId, crypto.randomUUID()),
    binding.handle.replace('"default"', '"auto"'),
  ])
    expect(() => claudeCheckpointOf({ ...binding, handle })).toThrow(
      "Invalid owned Claude checkpoint",
    );
  expect(() =>
    claudeCheckpointOf({
      ...binding,
      runtimeId: "../escape",
      handle: binding.handle.replace(binding.runtimeId, "../escape"),
    }),
  ).toThrow("Invalid owned Claude checkpoint");
});

test("the daemon's Claude settings map to the owned launch", () => {
  expect(ownedClaudePermissionMode(undefined)).toBe("bypassPermissions");
  expect(ownedClaudePermissionMode("bypass")).toBe("bypassPermissions");
  expect(ownedClaudePermissionMode("default")).toBe("default");
  expect(ownedClaudeCommand([], "/bin/claude")).toEqual(["/bin/claude"]);
  expect(ownedClaudeCommand(["disclaim", "--"], "/bin/claude")).toEqual([
    "disclaim",
    "--",
    "/bin/claude",
  ]);
});

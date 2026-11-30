import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
const projects = mkdtempSync(join(tmpdir(), "owned-claude-projects-"));
afterAll(() => rmSync(projects, { recursive: true, force: true }));

function writeTranscript(sessionId: string) {
  mkdirSync(join(projects, "project"), { recursive: true });
  writeFileSync(join(projects, "project", `${sessionId}.jsonl`), "");
}

function profile() {
  return claudeOwnedProfile({
    binary: () => "claude",
    spawnPrefix: () => [],
    permissionSetting: () => "default",
    configuredArgs: () => "",
    projectsDirs: () => [projects],
    checkpointDir: () => join(projects, "checkpoints"),
    versionTimeoutMs: 1_000,
    expectEcho: () => {},
    bindTranscript: async (conversationId, sessionId, cwd) => {
      bound.push(`${conversationId}:${sessionId}:${cwd}`);
    },
  });
}

async function readyBinding(): Promise<ReadyBinding> {
  const started = await profile().start(request, () => {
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
  const binding = await readyBinding();
  expect(await profile().reopen(binding, request)).toEqual({
    checkpoint: binding.runtimeId,
    resume: false,
    options: {
      sessionId: binding.runtimeId,
      permissionMode: "default",
      model: "opus",
    },
  });
  expect(bound.at(-1)).toBe(`conversation:${binding.runtimeId}:/fixture`);
  writeTranscript(binding.runtimeId);
  expect(await profile().reopen(binding, request)).toEqual({
    checkpoint: binding.runtimeId,
    resume: true,
    options: { permissionMode: "default", model: "opus" },
  });
});

test("a Claude checkpoint must name the binding's session and a known mode", async () => {
  const binding = await readyBinding();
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
  expect(ownedClaudePermissionMode("", undefined)).toBe("bypassPermissions");
  expect(ownedClaudePermissionMode("", "bypass")).toBe("bypassPermissions");
  expect(ownedClaudePermissionMode("", "default")).toBe("default");
  expect(ownedClaudeCommand([], "/bin/claude")).toEqual(["/bin/claude"]);
  expect(ownedClaudeCommand(["disclaim", "--"], "/bin/claude")).toEqual([
    "disclaim",
    "--",
    "/bin/claude",
  ]);
});

test.each([
  ["--permission-mode plan", "bypass", "plan"],
  ["--permission-mode=acceptEdits --model opus", undefined, "acceptEdits"],
  ["--permission-mode auto", "bypass", "default"],
  ["--allow-dangerously-skip-permissions", "bypass", "default"],
  ["--dangerously-skip-permissions", "default", "bypassPermissions"],
  ["--model opus", "default", "default"],
] as const)(
  "configured Claude args %j with the machine setting %j run owned Claude in %s",
  (args, setting, mode) => {
    expect(ownedClaudePermissionMode(args, setting)).toBe(mode);
  },
);

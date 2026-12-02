import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FENCED_RUNTIME_CAPABILITIES,
  type DefinitionPolicy,
  type ReadyBinding,
} from "@codecast/agent-clients/executionBinding";
import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import { SAFE_MODE_MANDATE } from "../agentLaunch.js";
import { acpOwnedProfile } from "./acp-owned-profile.js";
import { claudeOwnedProfile } from "./claude-owned-profile.js";
import { codexOwnedProfile } from "./codex-pilot-settings.js";
import type { OwnedRuntimeProfile } from "./driver.js";
import type { RuntimeStartRequest } from "./types.js";
import { parseEnsureRequest } from "./work-feed-parser.js";

const projects = mkdtempSync(join(tmpdir(), "owned-definition-"));
afterAll(() => rmSync(projects, { recursive: true, force: true }));

function request(
  agent: RuntimeStartRequest["target"]["requestedAgent"],
  transport: RuntimeStartRequest["target"]["transport"],
  definition?: DefinitionPolicy,
  model?: string,
): RuntimeStartRequest {
  return {
    target: {
      conversationId: "conversation",
      epoch: 1,
      projectPath: projects,
      requestedAgent: agent,
      transport,
    },
    ownerDeviceId: "device",
    daemonBootId: "boot",
    protocolVersion: 1,
    operationId: "start",
    requiredCapabilities: [
      ...FENCED_RUNTIME_CAPABILITIES,
      STEER_BATON_CAPABILITY,
    ],
    configuration: {
      revision: 1,
      ...(model ? { model } : {}),
      ...(definition ? { definition } : {}),
    },
    trigger: "start-session",
  };
}

function readyFrom(
  started: Awaited<ReturnType<OwnedRuntimeProfile["start"]>>,
  agent: ReadyBinding["requestedAgent"],
): ReadyBinding {
  if (started.result.state !== "started") throw new Error("not started");
  const { handle } = started.result;
  return {
    conversationId: "conversation",
    epoch: 1,
    requestedAgent: agent,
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

const refuseOpen = async (): Promise<never> => {
  throw new Error("a refused start must not open a provider session");
};

function claude() {
  return claudeOwnedProfile({
    account: () => ({ agent: "claude", env: {} }),
    binary: () => "claude",
    spawnPrefix: () => [],
    launchArgs: () => ["--permission-mode", "default"],
    projectsDirs: () => [projects],
    checkpointDir: () => join(projects, "checkpoints"),
    versionTimeoutMs: 1_000,
    expectEcho: () => {},
    bindTranscript: async () => {},
  });
}

function codex() {
  return codexOwnedProfile({
    command: () => ["codex"] as const,
    codexAccount: () => ({ agent: "codex", home: "/fixture-codex" }),
    permissions: () => ({
      sandbox: "workspace-write",
      approvalPolicy: "on-request",
    }),
    instructions: async () => ({ text: "codecast context" }) as never,
  });
}

test("a read-only Claude definition runs in plan mode with its tool lists and prompt", async () => {
  const definition: DefinitionPolicy = {
    tools: ["Read", "Bash"],
    disallowedTools: ["WebFetch"],
    systemPrompt: "You review code.",
    promptMode: "replace",
    mode: "propose",
  };
  const start = request("claude", "sdk", definition);
  const binding = readyFrom(await claude().start(start, refuseOpen), "claude");
  expect(binding.handle).toContain('"permissionMode":"plan"');
  const reopened = await claude().reopen(binding, start);
  const options = reopened.options as Record<string, unknown>;
  expect(options).toMatchObject({
    permissionMode: "plan",
    tools: ["Read", "Bash"],
    systemPrompt: "You review code.",
    appendSystemPrompt: SAFE_MODE_MANDATE,
  });
  expect(options.disallowedTools).toEqual(
    expect.arrayContaining([
      "WebFetch",
      "Edit",
      "Write",
      "NotebookEdit",
      "ExitPlanMode",
      "Bash(git push:*)",
    ]),
  );
});

test("Claude never auto-approves through --allowedTools and refuses scoped allowlist rules", async () => {
  const start = request("claude", "sdk", { tools: ["Read", "Bash"] });
  const binding = readyFrom(await claude().start(start, refuseOpen), "claude");
  const options = (await claude().reopen(binding, start)).options as Record<
    string,
    unknown
  >;
  expect(options.tools).toEqual(["Read", "Bash"]);
  expect(options).not.toHaveProperty("allowedTools");

  const scoped = request("claude", "sdk", {
    tools: ["Read", "Bash(git log:*)"],
  });
  const refused = await claude().start(scoped, refuseOpen);
  expect(refused.result).toMatchObject({
    state: "failed-before-effect",
    failure: {
      code: "OWNED_CLAUDE_RESTRICTION_UNSUPPORTED",
      details: { unsupported: "scoped tool allowlist rules" },
    },
  });
  await expect(claude().reopen(binding, scoped)).rejects.toThrow(
    "OWNED_CLAUDE_RESTRICTION_UNSUPPORTED",
  );
});

test("an apply Claude definition appends its prompt and keeps the default mode", async () => {
  const start = request("claude", "sdk", {
    systemPrompt: "Be brief.",
    disallowedTools: ["Bash"],
  });
  const binding = readyFrom(await claude().start(start, refuseOpen), "claude");
  const options = (await claude().reopen(binding, start)).options as Record<
    string,
    unknown
  >;
  expect(options).toMatchObject({
    permissionMode: "default",
    appendSystemPrompt: "Be brief.",
    disallowedTools: ["Bash"],
  });
  expect(options.systemPrompt).toBeUndefined();
  expect(options.tools).toBeUndefined();
});

test("a read-only Codex definition never asks for approval in a read-only sandbox", async () => {
  let opened: Record<string, unknown> | undefined;
  await codex().start(
    request("codex", "app-server", {
      systemPrompt: "You review code.",
      mode: "propose",
    }),
    async (spec) => {
      opened = spec.options as Record<string, unknown>;
      return { getCheckpoint: () => "thread-1" } as never;
    },
  );
  expect(opened).toMatchObject({
    sandbox: "read-only",
    approvalPolicy: "never",
    developerInstructions: `codecast context\n\nYou review code.\n\n${SAFE_MODE_MANDATE}`,
  });
  expect(opened?.baseInstructions).toBeUndefined();

  await codex().start(
    request("codex", "app-server", {
      systemPrompt: "Only this.",
      promptMode: "replace",
    }),
    async (spec) => {
      opened = spec.options as Record<string, unknown>;
      return { getCheckpoint: () => "thread-2" } as never;
    },
  );
  expect(opened).toMatchObject({
    baseInstructions: "Only this.",
    developerInstructions: "codecast context",
    approvalPolicy: "untrusted",
  });
});

test("Codex refuses tool lists before it opens a session", async () => {
  for (const definition of [
    { tools: ["shell"] },
    { disallowedTools: ["apply_patch"] },
  ]) {
    const started = await codex().start(
      request("codex", "app-server", definition),
      refuseOpen,
    );
    expect(started.result).toMatchObject({
      state: "failed-before-effect",
      failure: {
        code: "OWNED_CODEX_RESTRICTION_UNSUPPORTED",
        retryable: false,
      },
    });
  }
  const binding: ReadyBinding = {
    ...readyFrom(
      await codex().start(request("codex", "app-server"), async () => {
        return { getCheckpoint: () => "thread-3" } as never;
      }),
      "codex",
    ),
  };
  await expect(
    codex().reopen(
      binding,
      request("codex", "app-server", { tools: ["shell"] }),
    ),
  ).rejects.toThrow("OWNED_CODEX_RESTRICTION_UNSUPPORTED");
});

test("an ACP agent refuses every restriction it cannot enforce", async () => {
  const profile = acpOwnedProfile({ agent: "grok", versionTimeoutMs: 1_000 });
  const cases: [DefinitionPolicy, string][] = [
    [{ mode: "propose" }, "read-only mode"],
    [{ tools: ["read"] }, "tool allowlist"],
    [{ disallowedTools: ["edit"] }, "tool denylist"],
    [{ systemPrompt: "x" }, "system prompt"],
  ];
  for (const [definition, field] of cases) {
    const started = await profile.start(
      request("grok", "acp", definition),
      refuseOpen,
    );
    expect(started.result).toMatchObject({
      state: "failed-before-effect",
      failure: {
        code: "OWNED_GROK_RESTRICTION_UNSUPPORTED",
        details: { unsupported: field },
      },
    });
  }
});

test("an ACP start forwards the model and trusts the folder first", async () => {
  const trusted: string[] = [];
  const profile = acpOwnedProfile({
    agent: "antigravity",
    versionTimeoutMs: 1_000,
    trustFolder: async (agent, cwd) => {
      trusted.push(`${agent}:${cwd}`);
      return true;
    },
  });
  let options: unknown;
  const started = await profile.start(
    request("antigravity", "acp", { mode: "apply" }, "gemini-3-pro"),
    async (spec) => {
      options = spec.options;
      expect(trusted).toEqual([`antigravity:${projects}`]);
      return { getCheckpoint: () => "acp-session" } as never;
    },
  );
  expect(started.result.state).toBe("started");
  expect(options).toEqual({ model: "gemini-3-pro" });
});

test("the work feed carries a definition policy and rejects a bad one", () => {
  const definition: DefinitionPolicy = {
    tools: ["Read"],
    disallowedTools: ["Edit"],
    systemPrompt: "Review.",
    promptMode: "append",
    mode: "propose",
  };
  const wire = {
    ...request("claude", "sdk"),
    configuration: {
      revision: 1,
      definition: {
        tools: ["Read"],
        disallowedTools: ["Edit"],
        systemPrompt: "Review.",
        promptMode: "append",
        mode: "propose",
      },
    },
  };
  expect(parseEnsureRequest(wire).configuration.definition).toEqual(definition);
  expect(() =>
    parseEnsureRequest({
      ...wire,
      configuration: { revision: 1, definition: { mode: "write" } },
    }),
  ).toThrow("definition mode");
  expect(() =>
    parseEnsureRequest({
      ...wire,
      configuration: { revision: 1, definition: { tools: "Read" } },
    }),
  ).toThrow("definition tools");
});

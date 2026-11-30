import { afterAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
import { readClaudeCheckpoint } from "./claude-owned-checkpoints.js";
import { InMemoryExecutionOperationJournal } from "./local-journal.js";
import type { RuntimeStartRequest } from "./types.js";
import type { Config } from "../config/types.js";
import { terminalLaunchArgs } from "../launchCommand.js";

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
    launchArgs: () => ["--allow-dangerously-skip-permissions"],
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

test("the owned Claude command keeps the spawn prefix", () => {
  expect(ownedClaudeCommand([], "/bin/claude")).toEqual(["/bin/claude"]);
  expect(ownedClaudeCommand(["disclaim", "--"], "/bin/claude")).toEqual([
    "disclaim",
    "--",
    "/bin/claude",
  ]);
});

test.each([
  [{}, "bypassPermissions"],
  [{ agent_permission_modes: { claude: "bypass" } }, "bypassPermissions"],
  [{ agent_permission_modes: { claude: "default" } }, "default"],
  [
    {
      agent_args: { claude: "--permission-mode plan" },
      agent_permission_modes: { claude: "bypass" },
    },
    "plan",
  ],
  [
    { agent_args: { claude: "--permission-mode=acceptEdits --model opus" } },
    "acceptEdits",
  ],
  [{ agent_args: { claude: "--permission-mode=" } }, "default"],
  [{ agent_default_params: { claude: { "permission-mode": "plan" } } }, "plan"],
  [
    {
      agent_default_params: { claude: { "permission-mode": "" } },
      agent_permission_modes: { claude: "bypass" },
    },
    "default",
  ],
  [{ agent_args: { claude: "--permission-mode auto" } }, "default"],
  [
    { agent_args: { claude: "--allow-dangerously-skip-permissions" } },
    "default",
  ],
  [
    {
      agent_args: { claude: "--dangerously-skip-permissions" },
      agent_permission_modes: { claude: "default" },
    },
    "bypassPermissions",
  ],
  [
    {
      agent_args: { claude: "--model opus" },
      agent_permission_modes: { claude: "default" },
    },
    "default",
  ],
] as const)(
  "the terminal launch for config %j runs owned Claude in %s",
  (config, mode) => {
    expect(
      ownedClaudePermissionMode(terminalLaunchArgs("claude", config as Config)),
    ).toBe(mode);
  },
);

const checkpoints = () => join(projects, "checkpoints");
const signal = new AbortController().signal;
const rotation = (sessionId: string) =>
  ({
    session: "conversation",
    run: 1,
    seq: 2,
    kind: "context",
    turn: null,
    body: { data: { checkpoint: sessionId } },
  }) as unknown as Parameters<
    ReturnType<typeof claudeOwnedProfile>["observe"]
  >[1];

test("a receipt under the session a /clear opened moves the stored checkpoint before the journal writes it", async () => {
  const owned = profile();
  const binding = await readyBinding();
  await owned.reopen(binding, request);
  const inner = new InMemoryExecutionOperationJournal().deliveryReceipts;
  const rotated = crypto.randomUUID();
  const storedAtWrite: (string | undefined)[] = [];
  const journal = owned.receiptJournal!({
    ...inner,
    async record(session, checkpoint, receipt, writeSignal) {
      storedAtWrite.push(
        readClaudeCheckpoint(checkpoints(), "conversation", 1)?.sessionId,
      );
      await inner.record(session, checkpoint, receipt, writeSignal);
    },
  });
  await journal.record(
    "conversation",
    rotated,
    { delivery_id: "delivery-1", provider_item_id: "item", turn: "turn" },
    signal,
  );
  expect(storedAtWrite).toEqual([rotated]);
  expect((await owned.reopen(binding, request)).checkpoint).toBe(rotated);
  expect(
    await journal.find("conversation", rotated, "delivery-1", signal),
  ).toMatchObject({ delivery_id: "delivery-1" });
});

test("a receipt the journal refuses leaves the stored checkpoint where it was", async () => {
  const owned = profile();
  const { checkpoint } = await owned.reopen(await readyBinding(), request);
  const journal = owned.receiptJournal!({
    ...new InMemoryExecutionOperationJournal().deliveryReceipts,
    async record() {
      throw new Error("disk full");
    },
  });
  await expect(
    journal.record(
      "conversation",
      crypto.randomUUID(),
      { delivery_id: "delivery-1", provider_item_id: "item", turn: "turn" },
      signal,
    ),
  ).rejects.toThrow("disk full");
  expect(
    readClaudeCheckpoint(checkpoints(), "conversation", 1)?.sessionId,
  ).toBe(checkpoint);
});

test("a /clear after the stored checkpoint is gone records the new session and binds its transcript", async () => {
  const owned = profile();
  const binding = await readyBinding();
  await owned.reopen(binding, request);
  for (const name of readdirSync(checkpoints()))
    rmSync(join(checkpoints(), name));
  const rotated = crypto.randomUUID();
  await owned.observe(binding, rotation(rotated));
  expect(
    readClaudeCheckpoint(checkpoints(), "conversation", 1)?.sessionId,
  ).toBe(rotated);
  expect(bound.at(-1)).toBe(`conversation:${rotated}:/fixture`);
});

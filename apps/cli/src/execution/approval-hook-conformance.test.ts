import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Id } from "../../../server/convex/_generated/dataModel";
import {
  answerUnfencedAcpPrompt,
  codexHookDecision,
  fencedApprovalDecision,
  unfencedClaudeHook,
} from "./approval-decision-client";
import { serveUnfencedClaudeHook } from "./approval-hook-server";
import { checkCodexApprovalRules } from "./codex-approval-rules";
import { claudeProjectInstructions } from "./approval-launch";
import { approvalToolFence } from "../launchCommand";
import type { SyncService } from "../syncService";
import { runTerminalPrint } from "./approval-print-client";
import { writeIdentity } from "../loopbackIdentity";

type Run = Parameters<typeof unfencedClaudeHook>[0];
type Decision = Awaited<ReturnType<Run["decide"]>>;
type Request = Parameters<Run["decide"]>[0];

const providerSession = "claude-session";
const signal = new AbortController().signal;
const workspace = { cwd: process.cwd() };
const version = { team: 0, user: 0, device: 0 };

function runWith(result: Decision) {
  const requests: Request[] = [];
  const run: Run = {
    conversation_id: "conversation" as Id<"conversations">,
    run_id: "run",
    channel: "structured",
    decide: async (request) => {
      requests.push(request);
      return result;
    },
    wait: async () => undefined,
    end: async () => true,
  };
  return { run, requests };
}

test.each([
  {},
  { kind: "other" },
  { kind: "execute" },
  { kind: "execute", rawInput: { command: 1 } },
])("R19 ACP rejects unknown or malformed requests %j", async (params) => {
  const { run, requests } = runWith({
    outcome: "deny",
    reason: "unclassified",
    policy_version: version,
  });
  expect(
    await answerUnfencedAcpPrompt(
      run,
      {
        promptId: "prompt",
        requestKey: "request",
        method: "session/request_permission",
        summary: "Run a tool",
        params,
        filePaths: [],
      },
      workspace.cwd,
      signal,
    ),
  ).toMatchObject({ type: "deny" });
  expect(requests[0]?.aspects).toMatchObject([
    { permission: "*", class: "unclassified" },
  ]);
});

test.each([
  { outcome: "allow", reason: "policy", policy_version: version },
  { outcome: "deny", reason: "policy", policy_version: version },
  { outcome: "ask", reason: "policy", policy_version: version },
] as const)(
  "W1 pre-tool publishes the policy decision %j",
  async (decision) => {
    const { run } = runWith(decision);
    expect(
      await unfencedClaudeHook(
        run,
        {
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command: "pwd" },
          tool_use_id: "tool",
        },
        workspace,
        signal,
      ),
    ).toMatchObject({
      hookSpecificOutput: { permissionDecision: decision.outcome },
    });
  },
);

test.each([
  [{ type: "allow" }, { behavior: "allow" }],
  [
    { type: "deny", message: "Use the safer command." },
    { behavior: "deny", message: "Use the safer command." },
  ],
  [{ type: "cancel" }, { behavior: "deny" }],
] as const)("W7 permission waits settle %j", async (answer, decision) => {
  const { run } = runWith({
    outcome: "ask",
    reason: "duplicate",
    policy_version: version,
    card_id: "card" as Id<"pending_permissions">,
    answer,
  });
  expect(
    await unfencedClaudeHook(
      run,
      {
        hook_event_name: "PermissionRequest",
        tool_name: "Bash",
        tool_input: { command: "pwd" },
        tool_use_id: "tool",
      },
      workspace,
      signal,
    ),
  ).toMatchObject({ hookSpecificOutput: { decision } });
});

test("AN4 sends the selected single Claude question option as its answer", async () => {
  const { run } = runWith({
    outcome: "ask",
    reason: "duplicate",
    policy_version: version,
    card_id: "card" as Id<"pending_permissions">,
    answer: { type: "option", option_id: "0#1" },
  });
  const questions = [
    {
      question: "Which format?",
      options: [{ label: "Short" }, { label: "Full" }],
    },
  ];
  expect(
    await unfencedClaudeHook(
      run,
      {
        hook_event_name: "PermissionRequest",
        tool_name: "AskUserQuestion",
        tool_input: { questions },
        tool_use_id: "tool",
      },
      workspace,
      signal,
    ),
  ).toMatchObject({
    hookSpecificOutput: {
      decision: {
        behavior: "allow",
        updatedInput: { questions, answers: { "Which format?": "Full" } },
      },
    },
  });
});

test.each([
  [
    { type: "elicitation", action: "accept", content: { format: "short" } },
    "accept",
  ],
  [{ type: "deny" }, "decline"],
  [{ type: "cancel" }, "cancel"],
] as const)(
  "W8 translates a settled elicitation to %s",
  async (answer, action) => {
    const { run } = runWith({
      outcome: "ask",
      reason: "duplicate",
      policy_version: version,
      card_id: "card" as Id<"pending_permissions">,
      answer,
    });
    const hook = {
      hook_event_name: "Elicitation",
      elicitation_id: "id",
      session_id: providerSession,
      mode: "form",
      message: "Choose the format",
      requested_schema: {
        type: "object",
        properties: { format: { type: "string" } },
      },
    };
    expect(
      await unfencedClaudeHook(run, hook, workspace, signal),
    ).toMatchObject({
      hookSpecificOutput: {
        action,
        ...(answer.type === "elicitation" ? { content: answer.content } : {}),
      },
    });
  },
);

test("LC3 the shell wrapper keeps an elicitation's generated ID across retries", async () => {
  const { run, requests } = runWith({
    outcome: "ask",
    reason: "duplicate",
    policy_version: version,
    card_id: "card" as Id<"pending_permissions">,
    answer: undefined,
  });
  let replies = 0;
  run.wait = async () =>
    ++replies === 1 ? undefined : { type: "elicitation", action: "decline" };
  const hook = await serveUnfencedClaudeHook(run, workspace, providerSession);
  try {
    const child = Bun.spawn(["sh", "-c", hook.elicitation], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    child.stdin.write(
      JSON.stringify({
        hook_event_name: "Elicitation",
        session_id: providerSession,
        mode: "form",
        message: "Choose the format",
        requested_schema: { type: "object", properties: {} },
      }),
    );
    await child.stdin.end();
    expect(JSON.parse(await new Response(child.stdout).text())).toMatchObject({
      hookSpecificOutput: { action: "decline" },
    });
    expect(await child.exited).toBe(0);
    expect(requests.map(({ request_key }) => request_key)).toEqual([
      expect.stringMatching(
        /^claude-elicitation:claude-session:[0-9a-f-]{36}$/i,
      ),
      requests[0]?.request_key,
    ]);
  } finally {
    hook.close();
  }
});

test("LX4 rejects an allow rule in the active account or a parent project", () => {
  const root = mkdtempSync(join(tmpdir(), "approval-rules-"));
  try {
    const account = join(root, "account");
    const project = join(root, "project");
    const folder = join(project, "nested");
    mkdirSync(folder, { recursive: true });
    for (const rules of [
      join(account, "rules"),
      join(project, ".codex", "rules"),
    ]) {
      mkdirSync(rules, { recursive: true });
      const file = join(rules, "default.rules");
      writeFileSync(
        file,
        'prefix_rule(pattern = ["git"], decision = "prompt")',
      );
      expect(() => checkCodexApprovalRules(folder, account)).not.toThrow();
      writeFileSync(file, 'prefix_rule(pattern = ["git"], decision = "allow")');
      expect(() => checkCodexApprovalRules(folder, account)).toThrow(
        "Swarm refuses this launch",
      );
      rmSync(file);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each([
  ["spawn_agent", "agent", { agent_type: "explore" }],
  ["view_image", "image", { path: "picture.png" }],
] as const)(
  "R22/LX2 enforces %s through the Codex tool hook",
  async (tool_name, permission, tool_input) => {
    const { run, requests } = runWith({
      outcome: "ask",
      reason: "policy",
      policy_version: version,
    });
    const hook = {
      tool_name,
      tool_input,
      tool_use_id: "tool",
      agent_id: "child",
      session_id: "session",
    };
    expect(await codexHookDecision(run.decide, workspace.cwd, hook)).toContain(
      "needs approval",
    );
    expect(requests).toMatchObject([
      {
        request_key: "codex-hook:session:child:tool",
        aspects: [{ permission }],
      },
    ]);
  },
);

test("LC5 reads Claude project instructions in root-to-cwd order", () => {
  const root = mkdtempSync(join(tmpdir(), "approval-instructions-"));
  try {
    const cwd = join(root, "child");
    mkdirSync(join(root, ".git"));
    mkdirSync(join(root, ".claude"));
    mkdirSync(join(cwd, ".claude"), { recursive: true });
    const paths = [
      "CLAUDE.md",
      ".claude/CLAUDE.md",
      "child/CLAUDE.md",
      "child/.claude/CLAUDE.md",
      "child/CLAUDE.local.md",
    ];
    paths.forEach((path, index) =>
      writeFileSync(join(root, path), `approval-fixture-${index}`),
    );
    expect([
      ...(claudeProjectInstructions(cwd).match(/approval-fixture-\d/g) ?? []),
    ]).toEqual(paths.map((_, index) => `approval-fixture-${index}`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the tool fence uses approval action keys for the provider's tool names", () => {
  expect(
    approvalToolFence([
      "Write",
      "Edit",
      "MultiEdit",
      "NotebookEdit",
      "Read",
      "Grep",
      "Glob",
      "LS",
      "Task",
      "Agent",
      "Bash",
    ]),
  ).toEqual([
    "edit",
    "edit",
    "edit",
    "edit",
    "read",
    "read",
    "read",
    "read",
    "agent",
    "agent",
    "bash",
  ]);
});

test("T8 a hung decide request fails closed after the 30-second deadline", async () => {
  const deadline = new AbortController();
  const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(
    deadline.signal,
  );
  const pending = Promise.withResolvers<never>();
  const sync = {
    getApiToken: () => "fixture-token",
    getClient: () => ({ mutation: () => pending.promise }),
  } as unknown as SyncService;
  const decide = fencedApprovalDecision(sync, {
    session: "fixture",
    run: 1,
    fencing_token: "lease",
  });
  try {
    const result = decide({
      request_key: "request",
      stage: "pre_check",
      kind: "permission",
      aspects: [
        { class: "plain", permission: "bash", patterns: ["pwd"], always: [] },
      ],
      tool_name: "Bash",
      arguments_preview: "pwd",
    });
    expect(timeout).toHaveBeenCalledWith(30_000);
    deadline.abort();
    expect(await result).toMatchObject({
      outcome: "deny",
      reason: "lookup_failed",
    });
  } finally {
    timeout.mockRestore();
  }
});

test("RR2 terminal print refuses an unreachable local daemon before spawning the provider", async () => {
  const directory = mkdtempSync(join(tmpdir(), "approval-daemon-unreachable-"));
  const previous = process.env.CODECAST_DIR;
  const listener = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  });
  const port = listener.port!;
  listener.stop(true);
  try {
    process.env.CODECAST_DIR = directory;
    writeIdentity(directory, {
      port,
      token: "fixture-token",
      created_at: Date.now(),
    });
    await expect(
      runTerminalPrint(
        "claude",
        "fixture-claude",
        [],
        { cwd: directory, inheritStdin: false },
        async () => {
          throw new Error("Unreachable daemon started the provider");
        },
      ),
    ).rejects.toThrow(
      "Start the codecast daemon first; the approval policy needs it.",
    );
  } finally {
    if (previous === undefined) delete process.env.CODECAST_DIR;
    else process.env.CODECAST_DIR = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});

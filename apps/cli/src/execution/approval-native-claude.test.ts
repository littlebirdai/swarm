import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { claudeProjectInstructions } from "./approval-launch";

const claude = Bun.which("claude");

test.skipIf(!claude)(
  "E2 native Claude sends project instructions with automatic settings disabled",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "native-claude-approval-"));
    const home = join(root, "home");
    const cwd = join(root, "project");
    mkdirSync(home);
    mkdirSync(cwd);
    const marker = `approval-fixture-${crypto.randomUUID()}`;
    writeFileSync(join(cwd, "CLAUDE.md"), marker + "\n");
    const calls: Record<string, unknown>[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (!new URL(request.url).pathname.endsWith("/messages"))
          return Response.json({});
        calls.push((await request.json()) as Record<string, unknown>);
        return Response.json(
          {
            type: "error",
            error: {
              type: "invalid_request_error",
              message: "end offline approval fixture",
            },
          },
          { status: 400 },
        );
      },
    });
    try {
      const child = Bun.spawn(
        [
          claude!,
          "--print",
          "--output-format",
          "stream-json",
          "--input-format",
          "stream-json",
          "--verbose",
          "--permission-mode",
          "default",
          "--setting-sources",
          "",
          "--append-system-prompt",
          claudeProjectInstructions(cwd),
          "--permission-prompt-tool",
          "stdio",
          "--settings",
          '{"hooks":{}}',
        ],
        {
          cwd,
          env: {
            PATH: process.env.PATH,
            HOME: home,
            CLAUDE_CONFIG_DIR: join(home, ".claude"),
            ANTHROPIC_BASE_URL: String(server.url),
            ANTHROPIC_AUTH_TOKEN: "offline-fixture",
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          },
          stdin: "pipe",
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      const timeout = setTimeout(() => child.kill(), 12_000);
      try {
        child.stdin.write(
          JSON.stringify({
            type: "user",
            message: {
              role: "user",
              content: [{ type: "text", text: "Offline fixture request" }],
            },
            parent_tool_use_id: null,
            session_id: "",
          }) + "\n",
        );
        await child.stdin.end();
        await child.exited;
        expect(calls.length).toBeGreaterThan(0);
        expect(JSON.stringify(calls.at(-1)?.system)).toContain(marker);
      } finally {
        clearTimeout(timeout);
        child.kill();
      }
    } finally {
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  },
  16_000,
);

function anthropicStream(tool?: { name: string; input: object }) {
  const events = [
    {
      type: "message_start",
      message: {
        id: "msg_native_fixture",
        type: "message",
        role: "assistant",
        model: "claude-opus-4-6",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: tool
        ? {
            type: "tool_use",
            id: "toolu_native_fixture",
            name: tool.name,
            input: {},
          }
        : { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: tool
        ? {
            type: "input_json_delta",
            partial_json: JSON.stringify(tool.input),
          }
        : { type: "text_delta", text: "ANSWER_RECEIVED" },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: {
        stop_reason: tool ? "tool_use" : "end_turn",
        stop_sequence: null,
      },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ];
  return new Response(
    events
      .map(
        (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

const nativeQuestions = [
  {
    question: "Which color?",
    header: "Color",
    multiSelect: false,
    options: [
      { label: "Blue", description: "Ocean" },
      { label: "Orange", description: "Fruit" },
    ],
  },
];

const nativeTouch = {
  name: "Bash",
  input: { command: "touch approval-marker" },
};
const nativePwd = { name: "Bash", input: { command: "pwd" } };
const nativeAllowTouch = { permissions: { allow: ["Bash(touch:*)"] } };

function nativePreToolHook(decision: "ask" | "deny") {
  const hook = JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: decision,
      permissionDecisionReason: "Approval fixture",
    },
  });
  return {
    hooks: {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [{ type: "command", command: `printf '%s' '${hook}'` }],
        },
      ],
    },
  };
}

function nativePermissionHook(
  decision?: "allow",
  timing?: { wait: number; timeout: number },
) {
  const output = decision
    ? JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: decision },
        },
      })
    : "{}";
  return {
    hooks: {
      PermissionRequest: [
        {
          matcher: "Bash",
          hooks: [
            {
              type: "command",
              command: `${timing ? `sleep ${timing.wait}; ` : ""}printf '%s' '${output}'`,
              ...(timing && { timeout: timing.timeout }),
            },
          ],
        },
      ],
    },
  };
}

const nativeLifecycleHooks = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "Stop",
  "SessionEnd",
];
const nativeLifecycleSettings = {
  hooks: Object.fromEntries(
    nativeLifecycleHooks.map((name) => [
      name,
      [
        {
          hooks: [
            {
              type: "command",
              command: `printf '%s\\n' '${name}' >> approval-hooks`,
            },
          ],
        },
      ],
    ]),
  ),
};

const nativeClaudeCases: {
  name: string;
  tool: NonNullable<Parameters<typeof anthropicStream>[0]>;
  settings?: object;
  projectSettings?: object;
  flags?: string[];
  expectedMode?: string;
  settingSources?: string;
  trustProject?: boolean;
  stdioPrompt?: boolean;
  runHooks?: string[];
  elicits?: boolean;
  asks: boolean;
  writes?: boolean;
  modelResult?: string;
}[] = [
  {
    name: "C1 default runs a safe shell read",
    tool: nativePwd,
    asks: false,
  },
  {
    name: "C1 default asks before running a non-safe shell command",
    tool: nativeTouch,
    asks: true,
  },
  {
    name: "C2 an automatic project allow does not load",
    tool: nativeTouch,
    projectSettings: nativeAllowTouch,
    asks: true,
  },
  {
    name: "C3 project rules still ask while the project is untrusted",
    tool: nativeTouch,
    projectSettings: nativeAllowTouch,
    settingSources: "project",
    asks: true,
  },
  {
    name: "C4 a trusted project can allow the command",
    tool: nativeTouch,
    projectSettings: nativeAllowTouch,
    settingSources: "project",
    trustProject: true,
    asks: false,
    writes: true,
  },
  {
    name: "C5 an explicit allow in the settings argument still loads",
    tool: nativeTouch,
    settings: nativeAllowTouch,
    asks: false,
    writes: true,
  },
  {
    name: "C6 the PreToolUse ask reaches the prompt channel",
    tool: nativePwd,
    settings: nativePreToolHook("ask"),
    asks: true,
  },
  {
    name: "C7 the PreToolUse denial blocks even an explicit allow",
    tool: nativeTouch,
    settings: { ...nativeAllowTouch, ...nativePreToolHook("deny") },
    asks: false,
    modelResult: "Approval fixture",
  },
  {
    name: "C8 without a permission flag the installed binary starts in default with the fixture key",
    tool: nativePwd,
    flags: [],
    expectedMode: "default",
    asks: false,
  },
  {
    name: "C9 hooks supplied through settings run throughout a print session",
    tool: nativePwd,
    settings: nativeLifecycleSettings,
    runHooks: nativeLifecycleHooks,
    asks: false,
  },
  {
    name: "C10 a PermissionRequest hook can allow a print command without a prompt channel",
    tool: nativeTouch,
    settings: nativePermissionHook("allow"),
    stdioPrompt: false,
    asks: false,
    writes: true,
  },
  {
    name: "C10 a print command is denied when its hook gives no decision",
    tool: nativeTouch,
    settings: nativePermissionHook(),
    stdioPrompt: false,
    asks: false,
  },
  {
    name: "C11 an approval hook is allowed its configured wait",
    tool: nativeTouch,
    settings: nativePermissionHook("allow", { wait: 1, timeout: 5 }),
    stdioPrompt: false,
    asks: false,
    writes: true,
  },
  {
    name: "C11 an approval hook that times out fails closed",
    tool: nativeTouch,
    settings: nativePermissionHook("allow", { wait: 3, timeout: 1 }),
    stdioPrompt: false,
    asks: false,
  },
  {
    name: "C13 the Elicitation hook runs before Claude emits the MCP request",
    tool: { name: "mcp__fixture__choose", input: {} },
    settings: {
      hooks: {
        Elicitation: [
          {
            hooks: [
              {
                type: "command",
                command: "echo Elicitation >> approval-hooks",
              },
            ],
          },
        ],
      },
    },
    asks: false,
    elicits: true,
    runHooks: ["Elicitation"],
    modelResult: "Fixture accept: Blue",
  },
  {
    name: "C14 bare mode ignores even explicit PreToolUse hooks",
    tool: nativePwd,
    settings: nativePreToolHook("ask"),
    flags: ["--permission-mode=default", "--bare"],
    asks: false,
  },
  {
    name: "C15 a PreToolUse ask overrides allowedTools",
    tool: nativePwd,
    settings: nativePreToolHook("ask"),
    flags: ["--permission-mode=default", "--allowedTools=Bash"],
    asks: true,
  },
  {
    name: "C16 the selected AskUserQuestion option reaches the next model request",
    tool: { name: "AskUserQuestion", input: { questions: nativeQuestions } },
    asks: true,
    modelResult: '\"Which color?\"=\"Blue\"',
  },
  {
    name: "C17 ExitPlanMode in default mode never reaches the prompt channel",
    tool: { name: "ExitPlanMode", input: {} },
    asks: false,
  },
  {
    name: "C17 ExitPlanMode in plan mode reaches the prompt channel",
    tool: { name: "ExitPlanMode", input: {} },
    flags: ["--permission-mode=plan"],
    asks: true,
  },
];

for (const scenario of nativeClaudeCases)
  test.skipIf(!claude)(
    `E2 native Claude ${scenario.name}`,
    async () => {
      const root = mkdtempSync(join(tmpdir(), "native-claude-tool-"));
      const home = join(root, "home");
      const cwd = join(root, "project");
      const config = join(home, ".claude");
      mkdirSync(home);
      mkdirSync(cwd);
      const calls: { hasInstructions: boolean; lastToolResult?: string }[] = [];
      if (scenario.trustProject) {
        mkdirSync(config);
        const trust = JSON.stringify({
          projects: { [realpathSync(cwd)]: { hasTrustDialogAccepted: true } },
        });
        writeFileSync(join(home, ".claude.json"), trust);
        writeFileSync(join(config, ".claude.json"), trust);
      }
      const marker = "Native approval question fixture";
      writeFileSync(join(cwd, "CLAUDE.md"), marker + "\n");
      if (scenario.projectSettings) {
        mkdirSync(join(cwd, ".claude"));
        writeFileSync(
          join(cwd, ".claude", "settings.json"),
          JSON.stringify(scenario.projectSettings),
        );
      }
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          if (!new URL(request.url).pathname.endsWith("/messages"))
            return Response.json({});
          const body = (await request.json()) as {
            messages: { content?: { type: string; content?: unknown }[] }[];
          };
          const content = body.messages.at(-1)?.content;
          const result = Array.isArray(content)
            ? content.find((item) => item.type === "tool_result")?.content
            : undefined;
          calls.push({
            hasInstructions: JSON.stringify(body).includes(marker),
            ...(result !== undefined && {
              lastToolResult:
                typeof result === "string" ? result : JSON.stringify(result),
            }),
          });
          return anthropicStream(
            calls.length === 1 ? scenario.tool : undefined,
          );
        },
      });
      const child = spawn(
        claude!,
        [
          "--print",
          "--output-format=stream-json",
          "--input-format=stream-json",
          "--verbose",
          "--setting-sources",
          scenario.settingSources ?? "",
          ...(scenario.stdioPrompt === false
            ? []
            : ["--permission-prompt-tool=stdio"]),
          ...(scenario.flags ?? ["--permission-mode=default"]),
          ...(scenario.elicits
            ? [
                "--strict-mcp-config",
                "--mcp-config",
                JSON.stringify({
                  mcpServers: {
                    fixture: {
                      type: "stdio",
                      command: process.execPath,
                      args: [
                        join(
                          import.meta.dir,
                          "../test-helpers/native-elicitation-fixture.ts",
                        ),
                      ],
                    },
                  },
                }),
                "--allowedTools=mcp__fixture__choose",
              ]
            : []),
          ...(scenario.settings
            ? ["--settings", JSON.stringify(scenario.settings)]
            : []),
        ],
        {
          cwd,
          env: {
            PATH: process.env.PATH,
            HOME: home,
            CLAUDE_CONFIG_DIR: config,
            ANTHROPIC_BASE_URL: String(server.url),
            ANTHROPIC_AUTH_TOKEN: "offline-fixture",
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          },
          stdio: ["pipe", "pipe", "ignore"],
        },
      );
      const timeout = setTimeout(() => child.kill(), 12_000);
      const lines = createInterface({ input: child.stdout });
      const closed = Promise.withResolvers<number | null>();
      child.once("close", (code) => closed.resolve(code));
      const send = (frame: object) =>
        child.stdin.write(JSON.stringify(frame) + "\n");
      const requests: string[] = [];
      let result: unknown;
      let permissionMode: unknown;
      let elicited = false;
      try {
        send({
          type: "user",
          message: {
            role: "user",
            content: [{ type: "text", text: "Run the approval fixture" }],
          },
          parent_tool_use_id: null,
          session_id: "",
        });
        for await (const line of lines) {
          const frame = JSON.parse(line);
          if (frame.type === "system" && frame.subtype === "init")
            permissionMode = frame.permissionMode;
          if (
            frame.type === "control_request" &&
            frame.request.subtype === "can_use_tool"
          ) {
            const { tool_name, tool_use_id } = frame.request;
            requests.push(tool_name);
            send({
              type: "control_response",
              response: {
                subtype: "success",
                request_id: frame.request_id,
                response:
                  tool_name === "AskUserQuestion"
                    ? {
                        behavior: "allow",
                        toolUseID: tool_use_id,
                        updatedInput: {
                          questions: nativeQuestions,
                          answers: { "Which color?": "Blue" },
                        },
                      }
                    : {
                        behavior: "deny",
                        toolUseID: tool_use_id,
                        message: "The fixture denied the call",
                      },
              },
            });
          }
          if (
            frame.type === "control_request" &&
            frame.request.subtype === "elicitation"
          ) {
            elicited = true;
            expect(frame.request).toMatchObject({ message: "Which color?" });
            expect(
              readFileSync(join(cwd, "approval-hooks"), "utf8").trim(),
            ).toBe("Elicitation");
            send({
              type: "control_response",
              response: {
                subtype: "success",
                request_id: frame.request_id,
                response: { action: "accept", content: { color: "Blue" } },
              },
            });
          }
          if (frame.type === "result") {
            result = frame.result;
            child.stdin.end();
          }
        }
        expect(await closed.promise).toBe(0);
        expect(result).toBe("ANSWER_RECEIVED");
        expect(elicited).toBe(scenario.elicits ?? false);
        expect(calls).toHaveLength(2);
        expect(requests).toEqual(scenario.asks ? [scenario.tool.name] : []);
        expect(existsSync(join(cwd, "approval-marker"))).toBe(
          scenario.writes ?? false,
        );
        if (!scenario.settingSources)
          expect(calls[0]?.hasInstructions).toBe(false);
        if (scenario.expectedMode)
          expect(permissionMode).toBe(scenario.expectedMode);
        if (scenario.modelResult)
          expect(calls[1]?.lastToolResult).toContain(scenario.modelResult);
        if (scenario.runHooks)
          expect(
            readFileSync(join(cwd, "approval-hooks"), "utf8")
              .trim()
              .split("\n"),
          ).toEqual(scenario.runHooks);
      } finally {
        clearTimeout(timeout);
        child.stdin.end();
        child.kill();
        await closed.promise;
        server.stop(true);
        rmSync(root, { recursive: true, force: true });
      }
    },
    16_000,
  );

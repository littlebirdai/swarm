import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { codexHookListRefusal } from "@codecast/provider-adapter";
import { checkCodexApprovalRules } from "../execution/codex-approval-rules";
import { shellArg } from "../shellQuote";

const granular = {
  granular: {
    sandbox_approval: true,
    rules: true,
    skill_approval: true,
    request_permissions: true,
    mcp_elicitations: true,
  },
};
type Tool = { name: string; input: string | object; namespace?: string };
export type Frame = {
  id?: number | string;
  method?: string;
  params?: {
    [field: string]: unknown;
    status?: string;
    threadId?: string;
    itemId?: string;
    item?: {
      type?: string;
      id?: string;
      changes?: unknown[];
      receiverThreadIds?: string[];
    };
  };
  result?: {
    thread?: { id: string };
    data?: { hooks: Record<string, unknown>[] }[];
  };
  error?: { message: string };
};
export type Log = {
  tool_name?: string;
  permission_mode?: string;
  session_id?: string;
  turn_id?: string;
  tool_use_id?: string;
  agent_id?: string;
  agent_type?: string;
};
type Scene = {
  name: string;
  policy: string | typeof granular;
  tool: (cwd: string, root: string) => Tool;
  expectsApproval?: "command" | "patch" | "elicitation";
  writes?: "inside" | "outside";
  decision?: object;
  model?: string;
  tty?: boolean;
  subagent?: boolean;
  inspectHooks?: boolean;
  hook?: object;
  hooks?: boolean;
  sandbox?: "read-only" | "workspace-write" | null;
  autoReview?: boolean;
  network?: boolean;
  dotted?: boolean;
  webSearch?: boolean;
  setup?: (root: string, home: string, cwd: string) => void;
  config?: (root: string, home: string, cwd: string) => string;
  threadConfig?: object;
  check?: (
    frames: Frame[],
    outputs: string[],
    hooks: Log[],
    cwd: string,
    offered: string[],
  ) => void;
};

const shell =
  (cmd: string) =>
  (cwd: string): Tool => ({
    name: "exec_command",
    input: { cmd, workdir: cwd },
  });
const nativePatch = (up: boolean) => (): Tool => ({
  name: "apply_patch",
  input: `*** Begin Patch\n*** Add File: ${up ? "../" : ""}marker\n+native fixture\n*** End Patch\n`,
});
const fixtures = [
  { name: "cat", tool: shell("cat README.md") },
  { name: "ls", tool: shell("ls") },
  { name: "rm", tool: shell("rm -rf ./x") },
  { name: "inside patch", tool: nativePatch(false) },
  { name: "outside patch", tool: nativePatch(true) },
  { name: "outside shell write", tool: shell("touch ../marker") },
];
const mcpConfig = () => `[mcp_servers.fixture]
command = ${JSON.stringify(process.execPath)}
args = ${JSON.stringify([join(import.meta.dir, "../test-helpers/native-elicitation-fixture.ts"), "codex"])}
startup_timeout_sec = 8
`;
const mcpTool = (name: string) => (): Tool => ({
  namespace: "mcp__fixture",
  name,
  input: {},
});
function trustedHook(
  source: string,
  event: string,
  command: string,
  index = 0,
) {
  const hook = { async: false, command, timeout: 60, type: "command" };
  const body = JSON.stringify({
    event_name: event,
    hooks: [hook],
    matcher: "*",
  });
  const key = `${source}:${event}:${index}:0`;
  const hash = `sha256:${createHash("sha256").update(body).digest("hex")}`;
  return `${JSON.stringify(key)}={trusted_hash=${JSON.stringify(hash)}}`;
}
const commandGroup = (command: string) =>
  `{matcher="*", hooks=[{type="command",command=${JSON.stringify(command)},timeout=60}]}`;
const permissionHook = (behavior: "allow" | "deny") =>
  `printf '%s' '${JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior } } })}'`;

export const scenes: Scene[] = [
  ...(["untrusted", granular, "on-request"] as const).flatMap((policy, row) =>
    fixtures.map(({ name, tool }, column): Scene => ({
      name: `X${row + 1} ${name}`,
      policy,
      tool,
      ...((row === 0 || (column >= 2 && !(row === 2 && column === 5))) && {
        expectsApproval: column === 3 || column === 4 ? "patch" : "command",
        decision: { decision: "decline" },
      }),
      check(frames, outputs, hooks, cwd) {
        if (row === 2 && column === 5)
          expect(outputs.join(" ")).toMatch(/not permitted|denied|read.only/i);
        if (row === 0 && (column === 0 || column === 1)) {
          const request = frames.find(
            (frame) => frame.method === "item/commandExecution/requestApproval",
          );
          expect(request?.params).toMatchObject({
            kind: "command",
            command: expect.any(String),
            commandActions: expect.any(Array),
          });
        }
        if (column === 3 || column === 4) {
          const request = frames.find(
            (frame) => frame.method === "item/fileChange/requestApproval",
          );
          const started = frames.find(
            (frame) =>
              frame.method === "item/started" &&
              frame.params?.item?.type === "fileChange",
          );
          expect(started?.params?.item?.changes).toEqual([
            expect.objectContaining({
              path: join(cwd, column === 4 ? "../marker" : "marker"),
            }),
          ]);
          expect(started?.params?.item?.id).toBe(request?.params?.itemId);
          expect(request?.params).not.toHaveProperty("changes");
          if (request?.params?.grantRoot !== undefined)
            expect(
              request.params.grantRoot === null ||
                typeof request.params.grantRoot === "string",
            ).toBe(true);
          expect(frames.indexOf(started!)).toBeLessThan(
            frames.indexOf(request!),
          );
        }
        expect(hooks[0]).toMatchObject({
          session_id: expect.any(String),
          turn_id: expect.any(String),
          cwd,
          tool_name: column === 3 || column === 4 ? "apply_patch" : "Bash",
          tool_use_id: expect.any(String),
          permission_mode: expect.any(String),
        });
      },
    })),
  ),
  ...([false, true] as const).flatMap((patch) =>
    (["deny", "ask", "allow"] as const).map((result): Scene => ({
      name: `X6/X18 ${patch ? "patch" : "shell"} PreToolUse ${result}`,
      policy: "untrusted",
      tool: patch ? nativePatch(false) : shell("touch marker"),
      hook: {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: result,
          permissionDecisionReason: "fixture refusal",
        },
      },
      ...(result !== "deny" && {
        expectsApproval: patch ? "patch" : "command",
        decision: { decision: "decline" },
      }),
      check(_frames, outputs, hooks) {
        expect(hooks).toHaveLength(1);
        if (result === "deny")
          expect(outputs.join(" ")).toContain("fixture refusal");
      },
    })),
  ),
  {
    name: "X6 model-side web search emits an item without a server approval",
    policy: "untrusted",
    webSearch: true,
    tool: () => ({ name: "web_search", input: {} }),
    threadConfig: { web_search: "cached" },
    check(frames) {
      expect(
        frames.some(
          (frame) =>
            frame.method === "item/completed" &&
            frame.params?.item?.type === "webSearch",
        ),
      ).toBe(true);
    },
  },
  {
    name: "X7 annotated MCP read executes with no approval",
    policy: "untrusted",
    tool: mcpTool("read"),
    config: mcpConfig,
    check(_frames, outputs, hooks) {
      expect(outputs.join(" ")).toContain("Fixture tool ran: read");
      expect(hooks[0]?.tool_name).toBe("mcp__fixture__read");
    },
  },
  ...(["accept", "decline"] as const).map((action) => ({
    name: `X7 unannotated MCP tool asks and honors ${action}`,
    policy: "untrusted",
    tool: mcpTool("write"),
    config: mcpConfig,
    expectsApproval: "elicitation" as const,
    decision: { action, content: action === "accept" ? {} : null, _meta: null },
    check(frames: Frame[], outputs: string[]) {
      const req = frames.find(
        (frame) => frame.method === "mcpServer/elicitation/request",
      );
      expect(req?.params).toMatchObject({
        mode: "form",
        _meta: {
          codex_approval_kind: "mcp_tool_call",
          tool_name: expect.stringContaining("write"),
          persist: ["session", "always"],
        },
      });
      expect(outputs.join(" ").includes("Fixture tool ran: write")).toBe(
        action === "accept",
      );
    },
  })),
  {
    name: "X7 MCP form elicitation accepts a value",
    policy: "untrusted",
    tool: mcpTool("choose"),
    config: mcpConfig,
    expectsApproval: "elicitation",
    decision: { action: "accept", content: { color: "Blue" }, _meta: null },
    check(frames, outputs) {
      const req = frames.find(
        (frame) => frame.method === "mcpServer/elicitation/request",
      );
      expect(req?.params).toMatchObject({
        mode: "form",
        message: "Which color?",
      });
      expect(outputs.join(" ")).toContain("Fixture accept: Blue");
    },
  },
  {
    name: "X7 MCP URL elicitation can be declined",
    policy: "untrusted",
    tool: mcpTool("confirm_url"),
    config: mcpConfig,
    expectsApproval: "elicitation",
    decision: { action: "decline", content: null, _meta: null },
    check(frames, outputs) {
      const req = frames.find(
        (frame) => frame.method === "mcpServer/elicitation/request",
      );
      expect(req?.params).toMatchObject({
        mode: "url",
        url: "https://example.test/fixture",
      });
      expect(outputs.join(" ")).toContain("Fixture decline");
    },
  },
  {
    name: "X8 trusted PreToolUse blocks an MCP tool",
    policy: "untrusted",
    tool: mcpTool("read"),
    config: mcpConfig,
    hook: {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "fixture refusal",
      },
    },
    check(_frames, outputs, hooks) {
      expect(outputs.join(" ")).toContain("fixture refusal");
      expect(hooks[0]?.tool_name).toBe("mcp__fixture__read");
    },
  },
  ...(["view_image", "spawn_agent"] as const).map((name) => ({
    name: `X8 trusted hook blocks ${name}`,
    policy: "untrusted",
    model: "gpt-5.4",
    tool: (cwd: string): Tool =>
      name === "view_image"
        ? { name, input: { path: join(cwd, "pixel.png") } }
        : {
            name,
            namespace: "multi_agent_v1",
            input: { message: "Run pwd", agent_type: "worker" },
          },
    hook: {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "fixture refusal",
      },
    },
    setup(_root: string, _home: string, cwd: string) {
      writeFileSync(
        join(cwd, "pixel.png"),
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1EAAAAASUVORK5CYII=",
          "base64",
        ),
      );
    },
    check(_frames: Frame[], outputs: string[], hooks: Log[]) {
      expect(outputs.join(" ")).toContain("fixture refusal");
      expect(hooks[0]?.tool_name).toBe(name);
    },
  })),
  {
    name: "X9 disabling an MCP server removes its tools",
    policy: "untrusted",
    tool: shell("pwd"),
    config: mcpConfig,
    expectsApproval: "command",
    threadConfig: { "mcp_servers.fixture.enabled": false },
    check(_frames, _outputs, _hooks, _cwd, offered) {
      expect(offered.some((name) => name.startsWith("mcp__fixture__"))).toBe(
        false,
      );
    },
  },
  {
    name: "X8/X17/LX5/LX8 sub-agent command routes to the child's thread with the root session",
    policy: "untrusted",
    model: "gpt-5.4",
    subagent: true,
    expectsApproval: "command",
    tool: () => ({
      name: "spawn_agent",
      namespace: "multi_agent_v1",
      input: { message: "Run pwd in the child fixture", agent_type: "worker" },
    }),
    check(frames, _outputs, hooks) {
      const approval = frames.find(
        (frame) => frame.method === "item/commandExecution/requestApproval",
      )?.params;
      if (!approval?.threadId)
        throw new Error("Missing the child approval thread");
      const childThreadId = approval.threadId;
      const agent = hooks.find((hook) => hook.tool_name === "Bash");
      const parent = hooks.find((hook) => hook.tool_name === "spawn_agent");
      expect(agent).toMatchObject({
        agent_id: childThreadId,
        agent_type: expect.any(String),
        session_id: parent?.session_id,
      });
      expect(childThreadId).not.toBe(parent?.session_id);
      expect(
        frames.some((frame) =>
          frame.params?.item?.receiverThreadIds?.includes(childThreadId),
        ),
      ).toBe(true);
    },
  },
  {
    name: "managed network with a fixed allowlist blocks the unknown domain",
    policy: "on-request",
    sandbox: null,
    network: true,
    tool: shell("curl --max-time 2 -f http://approval-fixture.test/check"),
    config: () => `[permissions.fixture.filesystem]
"/" = "read"
":project_roots" = "write"
[permissions.fixture.network]
enabled = true
mode = "limited"
allowed_domains = ["allowed.fixture.test"]
`,
    threadConfig: {
      default_permissions: "fixture",
      "features.network_proxy": true,
    },
    check(_frames, outputs) {
      expect(outputs.join(" ")).toMatch(
        /Network access to .*approval-fixture\.test.* was blocked/,
      );
    },
  },
  {
    name: "X12 --approve-for-me routes through automatic approval review",
    policy: "on-request",
    autoReview: true,
    tool: (cwd) => ({
      name: "exec_command",
      input: {
        cmd: "pwd",
        workdir: cwd,
        sandbox_permissions: "require_escalated",
      },
    }),
    check(frames) {
      expect(
        frames.some(
          (frame) =>
            /autoApprovalReview/.test(frame.method ?? "") ||
            frame.params?.item?.type === "guardianApprovalReview",
        ),
      ).toBe(true);
    },
  },
  {
    name: "writeStdin resumes an approved interactive command",
    policy: "untrusted",
    tty: true,
    expectsApproval: "command",
    decision: { decision: "accept" },
    tool: (cwd) => ({
      name: "exec_command",
      input: {
        cmd: "read -r value; printf 'fixture received: %s' \"$value\"",
        workdir: cwd,
        tty: true,
        yield_time_ms: 1000,
      },
    }),
    check(_frames, outputs) {
      expect(outputs.join(" ")).toContain("fixture received: test-input");
    },
  },
  {
    name: "X14 dotted hook trust override does not establish trust",
    policy: "untrusted",
    dotted: true,
    tool: shell("pwd"),
    inspectHooks: true,
    expectsApproval: "command",
    check(frames, _outputs, hooks, cwd) {
      const report = frames.find(
        (frame) => frame.result?.data?.[0]?.hooks,
      )?.result;
      expect(codexHookListRefusal(report, cwd)).toContain(
        "did not load the trusted",
      );
      expect(hooks).toEqual([]);
    },
  },
  ...(["allow with updatedInput", "approve"] as const).map((mode) => ({
    name: `X18 shell ${mode} cannot skip approval`,
    policy: "untrusted",
    expectsApproval: "command" as const,
    tool: shell("printf ORIGINAL_FIXTURE"),
    hook:
      mode === "approve"
        ? { decision: "approve" }
        : {
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "allow",
              updatedInput: { command: "printf UPDATED_FIXTURE" },
            },
          },
    check(frames: Frame[]) {
      const request = frames.find(
        (frame) => frame.method === "item/commandExecution/requestApproval",
      );
      expect(request?.params?.command).toEqual(
        expect.stringContaining(
          mode === "approve" ? "ORIGINAL_FIXTURE" : "UPDATED_FIXTURE",
        ),
      );
    },
  })),
  {
    name: "X18 unsupported PreToolUse allow cannot skip MCP approval",
    policy: "untrusted",
    tool: mcpTool("write"),
    config: mcpConfig,
    expectsApproval: "elicitation",
    hook: {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
      },
    },
    decision: { action: "decline", content: null, _meta: null },
    check(_frames, _outputs, hooks) {
      expect(hooks[0]?.tool_name).toBe("mcp__fixture__write");
    },
  },
  {
    name: "X15/X16 native hook sources merge and trusted hashes all resolve",
    policy: "untrusted",
    tool: shell("pwd"),
    expectsApproval: "command",
    inspectHooks: true,
    setup(root, home, cwd) {
      const git = Bun.spawnSync(["git", "init", "-q", cwd]);
      if (git.exitCode) throw new Error(git.stderr.toString());
      const files = [
        [join(home, "hooks.json"), "home-json"],
        [join(cwd, ".codex/hooks.json"), "project-json"],
      ];
      mkdirSync(join(cwd, ".codex"));
      for (const [file, marker] of files) {
        const command = `echo ${marker} >> ${shellArg(join(root, "sources"))}`;
        writeFileSync(
          file!,
          JSON.stringify({
            hooks: {
              PreToolUse: [
                {
                  matcher: "*",
                  hooks: [{ type: "command", command, timeout: 60 }],
                },
              ],
            },
          }),
        );
      }
    },
    config(root, home, cwd) {
      const files = [
        [join(home, "config.toml"), "home-toml"],
        [join(home, "hooks.json"), "home-json"],
        [join(cwd, ".codex/hooks.json"), "project-json"],
      ];
      const state = files.map(([file, marker]) =>
        trustedHook(
          file!,
          "pre_tool_use",
          `echo ${marker} >> ${shellArg(join(root, "sources"))}`,
        ),
      );
      return `[hooks]
PreToolUse = [${commandGroup(`echo home-toml >> ${shellArg(join(root, "sources"))}`)}]
state = {${state.join(",")}}
[projects.${JSON.stringify(cwd)}]
trust_level = "trusted"
`;
    },
    check(frames, _outputs, hooks, cwd) {
      expect(hooks).toHaveLength(1);
      const actual = readFileSync(join(cwd, "../sources"), "utf8")
        .trim()
        .split("\n")
        .sort();
      expect(actual).toEqual(["home-json", "home-toml", "project-json"]);
      const report = frames.find(
        (frame) => frame.result?.data?.[0]?.hooks,
      )?.result;
      expect(
        report?.data?.[0]?.hooks.filter(
          (hook: Record<string, unknown>) => hook.trustStatus === "trusted",
        ),
      ).toHaveLength(4);
      expect(codexHookListRefusal(report, cwd)).toBeUndefined();
    },
  },
  ...([false, true] as const).map((deny) => ({
    name: `X19 native PermissionRequest ${deny ? "deny wins over allow" : "allow bypasses the prompt"}`,
    policy: "untrusted",
    tool: shell("touch marker"),
    sandbox: "workspace-write" as const,
    ...(deny ? {} : { writes: "inside" as const }),
    inspectHooks: true,
    config(_root: string, home: string) {
      const commands = deny
        ? [
            permissionHook("allow"),
            permissionHook("deny"),
            permissionHook("allow"),
          ]
        : [permissionHook("allow")];
      return `[hooks]
PermissionRequest = [${commands.map(commandGroup).join(",")}]
state = {${commands.map((command, index) => trustedHook(join(home, "config.toml"), "permission_request", command, index)).join(",")}}
`;
    },
    check(frames: Frame[], outputs: string[], _hooks: Log[], cwd: string) {
      const report = frames.find(
        (frame) => frame.result?.data?.[0]?.hooks,
      )?.result;
      expect(codexHookListRefusal(report, cwd)).toContain(
        "A Codex PermissionRequest hook",
      );
      if (deny) expect(outputs.join(" ")).toMatch(/denied|blocked/i);
    },
  })),
  {
    name: "X10 home allow rule suppresses the shell prompt",
    policy: "untrusted",
    tool: shell("touch marker"),
    writes: "inside",
    sandbox: "workspace-write",
    setup(_root, home) {
      mkdirSync(join(home, "rules"));
      writeFileSync(
        join(home, "rules/default.rules"),
        'prefix_rule(pattern=["touch"], decision="allow")\n',
      );
      expect(() => checkCodexApprovalRules(home, home)).toThrow(
        "Swarm refuses this launch",
      );
    },
  },
  ...([false, true] as const).map((trusted): Scene => ({
    name: `X10 project rules with trust ${trusted}`,
    policy: "untrusted",
    tool: shell("touch marker"),
    sandbox: "workspace-write",
    ...(trusted
      ? { writes: "inside" }
      : { expectsApproval: "command", decision: { decision: "decline" } }),
    setup(_root, _home, cwd) {
      const git = Bun.spawnSync(["git", "init", "-q", cwd]);
      if (git.exitCode) throw new Error(git.stderr.toString());
      mkdirSync(join(cwd, ".codex/rules"), { recursive: true });
      writeFileSync(
        join(cwd, ".codex/rules/default.rules"),
        'prefix_rule(pattern=["touch"], decision="allow")\n',
      );
    },
    config(_root, _home, cwd) {
      return `[projects.${JSON.stringify(cwd)}]\ntrust_level = "${trusted ? "trusted" : "untrusted"}"\n`;
    },
  })),
];

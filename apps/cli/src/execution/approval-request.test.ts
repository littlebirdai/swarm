import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  classifyClaudeTool,
  classifyCodexApproval,
  classifyFiles,
  codexSafeCommand,
} from "./approval-request";

const temp = mkdtempSync(join(tmpdir(), "approval-workspace-"));
const cwd = join(temp, "work");
const outside = join(temp, "outside");
mkdirSync(cwd);
mkdirSync(outside);
symlinkSync(outside, join(cwd, "escape"));
const workspace = { cwd };

afterAll(() => rmSync(temp, { force: true, recursive: true }));

const cases = [
  ["R1", "Bash", { command: "git status" }, "bash", "plain"],
  ["R2", "Bash", { command: "eval \$CMD" }, "bash", "opaque"],
  ["R3", "Read", { file_path: "README.md" }, "read", "plain"],
  ["R4", "Edit", { file_path: "notes.md" }, "edit", "plain"],
  ["R7", "Edit", { file_path: "escape/notes.md" }, "edit", "protected"],
  ["R8", "Edit", { file_path: ".codex/config.toml" }, "edit", "protected"],
  ["R10", "WebFetch", { url: "http://EXAMPLE.com/a" }, "webfetch", "plain"],
  ["R11", "WebSearch", { query: "test" }, "websearch", "plain"],
  ["R12", "Task", { subagent_type: "explore" }, "agent", "plain"],
  ["R13", "TodoWrite", {}, "todowrite", "inert"],
  ["R14", "ExitPlanMode", {}, "plan", "question"],
  ["R15", "AskUserQuestion", {}, "question", "question"],
  ["R7", "Glob", { pattern: "../outside/*" }, "read", "protected"],
  ["R7", "Glob", { pattern: join(outside, "*") }, "read", "protected"],
  ["R7", "Glob", { pattern: "escape/*.txt" }, "read", "protected"],
  ["R8", "Write", { file_path: ".MCP.JSON" }, "edit", "protected"],
  ["R8", "Edit", { file_path: ".Envrc" }, "edit", "protected"],
  ["R19", "Unclassified", {}, "*", "unclassified"],
  ["R19", "Bash", { command: 17 }, "*", "unclassified"],
  ["R20", "PluginTool", {}, "plugintool", "opaque"],
] as const;

for (const [id, tool, args, permission, requestClass] of cases) {
  test(id, () => {
    expect(classifyClaudeTool(tool, args, workspace)).toMatchObject({
      permission,
      class: requestClass,
    });
  });
}

test("R5 classifies a file change without paths as opaque", () => {
  expect(classifyFiles("edit", [], workspace)).toMatchObject({
    class: "opaque",
  });
});

test("R6 sorts nested keys and preserves the server tool name", () => {
  expect(
    classifyClaudeTool(
      "mcp__Github__Find__Items",
      {
        z: 7,
        a: [{ z: false, b: "example" }],
      },
      workspace,
    ),
  ).toMatchObject({
    permission: "mcp__github__find__items",
    patterns: ['Find__Items {"a":[{"b":"example","z":false}],"z":7}'],
    class: "plain",
  });
});

test("R6 classifies oversized patterns as opaque without saving the rule", () => {
  expect(
    classifyClaudeTool(
      "mcp__test__tool",
      { text: "x".repeat(4_000) },
      workspace,
    ),
  ).toMatchObject({ class: "opaque", always: [] });
});

test("R9 separates the file edit and its sandbox grant", () => {
  expect(
    classifyCodexApproval(
      "item/fileChange/requestApproval",
      { grantRoot: outside },
      workspace,
      ["file"],
    ),
  ).toMatchObject([
    { class: "plain", permission: "edit" },
    { class: "protected", permission: "sandbox" },
  ]);
});

test("R9 keeps edits outside the workspace protected when grantRoot is null", () => {
  expect(
    classifyCodexApproval(
      "item/fileChange/requestApproval",
      { grantRoot: null },
      workspace,
      [join(outside, "notes.md")],
    ),
  ).toMatchObject([{ class: "protected", permission: "edit", always: [] }]);
});

test("R10 classifies Codex network approvals with or without a host", () => {
  const classify = (networkApprovalContext: { host?: string }) =>
    classifyCodexApproval(
      "item/commandExecution/requestApproval",
      { command: "git status", networkApprovalContext },
      workspace,
    );
  expect(classify({ host: "EXAMPLE.COM" })).toMatchObject([
    { permission: "bash" },
    {
      class: "plain",
      permission: "network",
      patterns: ["example.com"],
      always: ["example.com"],
    },
  ]);
  for (const context of [{}, { host: "" }, { host: "  " }]) {
    expect(classify(context)).toMatchObject([
      { permission: "bash" },
      { class: "opaque", permission: "network", patterns: [], always: [] },
    ]);
  }
});

test("DF2 allows only resolved workspace reads without network access", () => {
  const commandActions = [{ type: "read", path: "README.md" }];
  expect(codexSafeCommand({ commandActions }, workspace)).toBe(true);
  for (const params of [
    { commandActions: [] },
    { commandActions: [{ type: "read", path: null }] },
    { commandActions: [{ type: "read", path: "escape/notes.md" }] },
    { commandActions: [{ type: "read", path: ".git/config" }] },
    { commandActions, networkApprovalContext: { host: "example.com" } },
  ])
    expect(codexSafeCommand(params, workspace)).toBe(false);
});

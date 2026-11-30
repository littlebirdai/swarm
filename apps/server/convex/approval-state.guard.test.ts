import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const root = import.meta.dir;
const sources = new Bun.Glob("**/*.ts");

function writeSites(isWrite: (node: ts.Node) => boolean) {
  const sites: string[] = [];
  for (const file of sources.scanSync(root)) {
    if (
      /^(?:_generated|schema)\//.test(file) ||
      /\.(?:test|testkit|guard)\./.test(file)
    )
      continue;
    const source = ts.createSourceFile(
      file,
      readFileSync(join(root, file), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    function visit(node: ts.Node, owner: string | undefined) {
      const nested = ts.isFunctionDeclaration(node) ? node.name?.text : owner;
      if (isWrite(node)) sites.push(`${file}:${nested ?? "module"}`);
      ts.forEachChild(node, (child) => visit(child, nested));
    }
    visit(source, undefined);
  }
  return [...new Set(sites)].sort();
}

function propertyNames(node: ts.Node) {
  return ts.isObjectLiteralExpression(node)
    ? node.properties.map((entry) => {
        if (ts.isSpreadAssignment(entry) && ts.isIdentifier(entry.expression))
          return entry.expression.text;
        return entry.name &&
          (ts.isIdentifier(entry.name) || ts.isStringLiteral(entry.name))
          ? entry.name.text
          : undefined;
      })
    : [];
}

test("SC1: the epoch pointer has exactly one production writer", () => {
  expect(
    writeSites(
      (node) =>
        (ts.isPropertyAssignment(node) ||
          ts.isShorthandPropertyAssignment(node)) &&
        (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
        node.name.text === "current_epoch",
    ),
  ).toEqual(["lib/execution-binding.state.ts:setCurrentExecutionEpoch"]);
});

test.each([
  [
    "pending_permissions",
    ["settled_by", "settlement"],
    "lib/approval-card.state.ts:transitionApprovalCard",
  ],
  [
    "approval_runs",
    ["ended_reason"],
    "lib/approval-run.state.ts:transitionApprovalRun",
  ],
  [
    "edge_prompt_answers",
    ["finished_at"],
    "lib/edge/prompt-answer.state.ts:transitionPromptAnswer",
  ],
] as const)("%s has one state transition writer", (table, fields, expected) => {
  const sites = writeSites((node) => {
    if (
      !ts.isCallExpression(node) ||
      !ts.isPropertyAccessExpression(node.expression)
    )
      return false;
    const method = node.expression.name.text;
    if (method !== "insert" && method !== "patch" && method !== "replace")
      return false;
    const [target, value] = node.arguments;
    if (!target || !value) return false;
    if (
      ts.isStringLiteral(target) &&
      target.text === table &&
      method === "insert"
    )
      return true;
    return (
      (table !== "edge_prompt_answers" ||
        node.getSourceFile().text.includes("edge_prompt_answers")) &&
      node.arguments
        .slice(1)
        .some((arg) =>
          propertyNames(arg).some((field) =>
            fields.some((name) => name === field),
          ),
        )
    );
  });
  expect(sites).toEqual([expected]);
});

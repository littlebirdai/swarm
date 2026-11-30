import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const root = import.meta.dir;
const sources = new Bun.Glob("**/*.ts");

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

const transitions = [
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
] as const;

function scanWrites() {
  const epoch = new Set<string>();
  const tables = new Map(
    transitions.map(([table]) => [table, new Set<string>()]),
  );
  for (const file of sources.scanSync(root)) {
    if (
      /^(?:_generated|schema)\//.test(file) ||
      /\.(?:test|testkit|guard)\./.test(file)
    )
      continue;
    const text = readFileSync(join(root, file), "utf8");
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    const namesEdgeAnswers = text.includes("edge_prompt_answers");
    function visit(node: ts.Node, owner: string | undefined) {
      const nested = ts.isFunctionDeclaration(node) ? node.name?.text : owner;
      if (
        (ts.isPropertyAssignment(node) ||
          ts.isShorthandPropertyAssignment(node)) &&
        (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
        node.name.text === "current_epoch"
      )
        epoch.add(`${file}:${nested ?? "module"}`);
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression)
      ) {
        const method = node.expression.name.text;
        const [target, value] = node.arguments;
        if (
          target &&
          value &&
          (method === "insert" || method === "patch" || method === "replace")
        ) {
          const writtenFields = node.arguments.slice(1).flatMap(propertyNames);
          for (const [table, fields] of transitions) {
            if (
              (method === "insert" &&
                ts.isStringLiteral(target) &&
                target.text === table) ||
              ((table !== "edge_prompt_answers" || namesEdgeAnswers) &&
                fields.some((field) => writtenFields.includes(field)))
            )
              tables.get(table)!.add(`${file}:${nested ?? "module"}`);
          }
        }
      }
      ts.forEachChild(node, (child) => visit(child, nested));
    }
    visit(source, undefined);
  }
  return { epoch, tables };
}

const writes = scanWrites();

test("SC1: the epoch pointer has exactly one production writer", () => {
  expect([...writes.epoch].sort()).toEqual([
    "lib/execution-binding.state.ts:setCurrentExecutionEpoch",
  ]);
});

test.each(transitions)(
  "%s has one state transition writer",
  (table, _fields, expected) => {
    expect([...writes.tables.get(table)!].sort()).toEqual([expected]);
  },
);

import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

const root = join(import.meta.dir, "../../../..");
const roots = [
  "apps/web",
  "apps/mobile",
  "packages",
  "platform/packages/engine",
];
const skip = new Set([
  "__tests__",
  "node_modules",
  ".next",
  "dist",
  "test-helpers",
]);
const stateKeys = new Set([
  "scopeMachine",
  "scopeSubscriptions",
  "scopeRecords",
  "syncLogScopeStamps",
  "deferredRemovals",
  "removedRows",
  "scopeRevocations",
]);
const cursorHelper =
  /^(?:scopeMetaKey|scopeMachineMetaKey|syncLogScopeMetaKey|scopeCursorKey)$/;

function owningMethod(node: ts.Node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isFunctionDeclaration(parent)) return parent.name?.text;
    if (ts.isPropertyAssignment(parent)) return parent.name.getText();
  }
}

function statePath(node: ts.Node): string[] {
  if (ts.isPropertyAccessExpression(node))
    return [...statePath(node.expression), node.name.text];
  if (ts.isElementAccessExpression(node))
    return [
      ...statePath(node.expression),
      ts.isStringLiteralLike(node.argumentExpression)
        ? node.argumentExpression.text
        : "[]",
    ];
  if (ts.isIdentifier(node)) return [node.text];
  return [];
}

function allowedWrite(file: string, key: string, node: ts.Node) {
  if (key === "syncMeta") {
    return (
      (file === "packages/client-store/src/inbox-store.ts" &&
        owningMethod(node) === "clearProtectedInboxMemory") ||
      (file === "packages/client-store/src/slices/sync-intake-slice.ts" &&
        owningMethod(node) === "recordSyncMeta") ||
      (file === "packages/client-store/src/slices/sync-cleanup-slice.ts" &&
        owningMethod(node) === "clearSyncMetaInDraft") ||
      (file === "packages/client-store/src/scope-replay-apply.ts" &&
        owningMethod(node) === "resetScopeCrawl") ||
      [
        "packages/client-store/src/inbox-hydration.ts",
        "packages/client-store/src/sync-replication.ts",
      ].includes(file)
    );
  }
  if (key === "scopeSubscriptions")
    return (
      file === "packages/client-store/src/slices/scope-subscription-slice.ts"
    );
  if (
    key === "scopeMachine" ||
    key === "scopeRecords" ||
    key === "deferredRemovals" ||
    key === "syncLogScopeStamps"
  )
    return [
      "packages/client-store/src/scope-replay-apply.ts",
      "packages/client-store/src/scope-replay-actions.ts",
    ].includes(file);
  return (
    key === "removedRows" &&
    file === "packages/client-store/src/removed-rows.ts"
  );
}

function violations(file: string, source: string): string[] {
  if (
    !/scopeMachine|scopeSubscriptions|scopeRecords|syncLogScopeStamps|deferredRemovals|removedRows|scopeRevocations|syncMeta|recordSyncMeta|clearSyncMeta/.test(
      source,
    )
  )
    return [];
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const importsCursorHelper = tree.statements.some(
    (statement) =>
      ts.isImportDeclaration(statement) &&
      statement.importClause?.namedBindings &&
      ts.isNamedImports(statement.importClause.namedBindings) &&
      statement.importClause.namedBindings.elements.some((entry) =>
        cursorHelper.test((entry.propertyName ?? entry.name).text),
      ),
  );
  const found: string[] = [];
  const report = (node: ts.Node, key: string) => {
    const { line } = tree.getLineAndCharacterOfPosition(node.getStart());
    found.push(`${file}:${line + 1} ${key}`);
  };
  function checkWrite(node: ts.Node) {
    const path = statePath(node);
    const key = path.find((name) => stateKeys.has(name) || name === "syncMeta");
    if (!key) return;
    const field = path[path.indexOf(key) + 1];
    if (
      key === "scopeSubscriptions" &&
      (field === "viewScopes" || field === "peerViews")
    )
      return;
    if (!allowedWrite(file, key, node)) report(node, key);
  }
  function walk(node: ts.Node) {
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    )
      checkWrite(node.left);
    if (ts.isDeleteExpression(node)) checkWrite(node.expression);
    if (
      ts.isPropertyAssignment(node) &&
      node.name.getText() === "scopeRevocations"
    )
      report(node, "stored scopeRevocations");
    if (
      ts.isPropertyAssignment(node) &&
      node.name.getText() === "denied" &&
      node.parent.parent &&
      ts.isPropertyAssignment(node.parent.parent) &&
      node.parent.parent.name.getText() === "scopeSubscriptions"
    )
      report(node, "stored scopeSubscriptions.denied");
    if (ts.isCallExpression(node)) {
      const name = statePath(node.expression).at(-1);
      const first = node.arguments[0];
      if (
        first &&
        (name === "set" || name === "setState") &&
        ts.isObjectLiteralExpression(first)
      ) {
        for (const property of first.properties) {
          const key = property.name?.getText().replace(/^['"]|['"]$/g, "");
          if (
            key &&
            (stateKeys.has(key) ||
              (key === "syncMeta" && !allowedWrite(file, key, node)))
          )
            report(node, key);
        }
      }
      if (
        first &&
        name === "syncTable" &&
        ts.isStringLiteralLike(first) &&
        first.text === "syncMeta" &&
        !allowedWrite(file, "syncMeta", node)
      )
        report(node, "syncMeta");
      if (
        first &&
        (name === "recordSyncMeta" || name === "clearSyncMeta") &&
        ((ts.isStringLiteralLike(first) && first.text.startsWith("synclog:")) ||
          (ts.isTemplateExpression(first) &&
            first.head.text.startsWith("synclog:")) ||
          (ts.isCallExpression(first) &&
            cursorHelper.test(statePath(first.expression).at(-1) ?? "")) ||
          (importsCursorHelper && ts.isIdentifier(first)))
      )
        report(node, "scope cursor via syncMeta");
    }
    ts.forEachChild(node, walk);
  }
  walk(tree);
  return found;
}

function* productionFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (
      entry.isDirectory() &&
      !skip.has(entry.name) &&
      !entry.name.startsWith(".")
    )
      yield* productionFiles(path);
    else if (
      entry.isFile() &&
      /\.(ts|tsx)$/.test(path) &&
      !/\.(test|spec|d)\.(ts|tsx)$/.test(path)
    )
      yield path;
  }
}

test("the scope machine and sync metadata have one writer", () => {
  expect(
    roots.flatMap((dir) =>
      [...productionFiles(join(root, dir))].flatMap((file) =>
        violations(relative(root, file), readFileSync(file, "utf8")),
      ),
    ),
  ).toEqual([]);
});

test.each([
  "s.scopeMachine = {};",
  "delete s.scopeSubscriptions[scope];",
  "s.scopeRecords.cursors[scope] = cursor;",
  "s.deferredRemovals[id] = change;",
  "delete s.removedRows[id];",
  "useInboxStore.setState({ scopeMachine: next });",
  "const state = { scopeRevocations: {} };",
  "const state = { scopeSubscriptions: { denied: {} } };",
  'store.clearSyncMeta("synclog:project:p1");',
  "store.recordSyncMeta(scopeMetaKey(scope), { cursor: 5 });",
  'import { scopeMetaKey as keyOf } from "./scope"; store.clearSyncMeta(key);',
  "draft.syncMeta[key] = value;",
  "delete draft.syncMeta[key];",
  'store.syncTable("syncMeta", value);',
  "store.setState({ syncMeta: metadata });",
])("rejects %s", (source) => {
  expect(violations("packages/example/src/mutant.ts", source)).toHaveLength(1);
});

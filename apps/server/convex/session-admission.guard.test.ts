import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const DIR = import.meta.dir;
const STATUS_WRITER = "lib/sessionStatusWriter.ts";
const GATE = "lib/session-admission.state.ts";
const ADMISSION_WRITERS = [
  "patchConversationAdmission",
  "insertAdmittedConversation",
];
const ADMISSION_IMPORTERS = [
  GATE,
  "conversationStatus.ts",
  "pendingMessageWrites.ts",
];
const ADMISSION_CALLERS: Array<[string, string]> = [
  ["conversationStatus.ts", "markSessionActive.handler"],
  ["pendingMessageWrites.ts", "reviveConversationOnDelivery"],
];
const SEAT_INSERT_FILES = new Set([
  "anchors.ts",
  "spawn.ts",
  "dispatch.ts",
  "taskSpawn.ts",
  "workflow_runs.ts",
  "conversationLifecycle.ts",
]);
const START_COMMANDS = ["start_session", "resume_session", "fork_session"];
const GATE_MODULE = "session-admission.state";
const SOURCE_OPTIONS: ts.CreateSourceFileOptions = {
  languageVersion: ts.ScriptTarget.Latest,
  jsDocParsingMode: ts.JSDocParsingMode.ParseNone,
};
const CLEARABLE = new Set([
  "cloud_placement",
  "inbox_killed_at",
  "inbox_dismissed_at",
  "inbox_closed_at",
]);
const DERIVED_KEYS = new Map([
  ["nesting_live_root_id", "lib/nesting-keys.state.ts"],
  ["live_device_id", "lib/nesting-keys.state.ts"],
  ["open_turn_person_starter", "lifecycleEvents.ts"],
]);
const FIXTURE_DB_IMPORT = /from "\.\/testDb"/;
const INSERT_HELPERS = new Set([
  "insertConversationWithStatus",
  "insertStartedConversation",
]);
const CHOKEPOINTS = new Set([
  "patchConversationLifecycle",
  "stampConversationHide",
  "insertConversationWithStatus",
  "insertStartedConversation",
  "insertAdmittedStartCommand",
]);

type Exemption = {
  file: string;
  fn: string;
  field: string;
  also?: string;
  table: string;
};

const EXEMPT: Exemption[] = [
  {
    file: "managedDevices.ts",
    fn: "completeEnrollment.handler",
    field: "status active",
    also: "enrolled_at",
    table: "the device enrollment row",
  },
  {
    file: "orgRoles.ts",
    fn: "performResumeRoleCore",
    field: "status active",
    table: "the org role row",
  },
  {
    file: "anchors.ts",
    fn: "provisionStandingAgent",
    field: "status active",
    also: "conversation_id",
    table: "the anchor row",
  },
  {
    file: "sources/app.ts",
    fn: "storeManifest.handler",
    field: "status active",
    also: "last_error",
    table: "the app source row",
  },
  {
    file: "lib/sourceHealth.ts",
    fn: "resumeSourcesOnConnect",
    field: "status active",
    also: "last_error",
    table: "the source health row",
  },
  {
    file: "lib/edge/device-move-transition.state.ts",
    fn: "activateRecordedDeviceMove",
    field: "owner_device_id",
    also: "execution_epoch",
    table: "the delivery attempt row",
  },
];

function stringLiteralText(node: ts.Expression): string | null {
  const source = unwrap(node);
  return ts.isStringLiteral(source) ? source.text : null;
}

function castsIn(node: ts.Node, sf: ts.SourceFile): string[] {
  const found: string[] = [];
  const visit = (current: ts.Node): void => {
    if (ts.isAsExpression(current)) {
      const type = current.type.getText(sf);
      if (type === "any" || type === "unknown") found.push(`as ${type}`);
    }
    ts.forEachChild(current, visit);
  };
  visit(node);
  return found;
}

function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  )
    current = current.expression;
  return current;
}

function entries(node: ts.Expression): Array<[string, ts.Expression, boolean]> {
  const source = unwrap(node);
  if (ts.isConditionalExpression(source))
    return [...entries(source.whenTrue), ...entries(source.whenFalse)];
  if (
    ts.isBinaryExpression(source) &&
    (source.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
      source.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  )
    return [...entries(source.left), ...entries(source.right)];
  if (!ts.isObjectLiteralExpression(source))
    return [["<dynamic>", source, true]];
  const out: Array<[string, ts.Expression, boolean]> = [];
  for (const property of source.properties) {
    if (ts.isSpreadAssignment(property)) {
      out.push(...entries(property.expression));
      continue;
    }
    const name = property.name;
    if (!name) continue;
    if (ts.isShorthandPropertyAssignment(property)) {
      out.push([property.name.text, property.name, false]);
      continue;
    }
    if (
      (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) &&
      ts.isPropertyAssignment(property)
    )
      out.push([name.text, property.initializer, false]);
  }
  return out;
}

function calleeName(call: ts.CallExpression): string {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return "";
}

function valueText(node: ts.Expression, sf: ts.SourceFile): string {
  const source = unwrap(node);
  return ts.isIdentifier(source) ? source.text : source.getText(sf);
}

function isStatusActive(value: ts.Expression): boolean {
  const source = unwrap(value);
  return ts.isStringLiteral(source) && source.text === "active";
}

function isClear(value: ts.Expression, sf: ts.SourceFile): boolean {
  return valueText(value, sf) === "undefined";
}

function enclosingFunction(node: ts.Node): string {
  let current: ts.Node = node.parent;
  let inner = "<module>";
  while (current) {
    if (ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) {
      const name = current.name;
      if (name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name)))
        return name.text;
      return inner;
    }
    if (
      ts.isVariableDeclaration(current) &&
      current.initializer &&
      (ts.isArrowFunction(current.initializer) ||
        ts.isFunctionExpression(current.initializer))
    ) {
      if (ts.isIdentifier(current.name)) return current.name.text;
      return inner;
    }
    if (
      ts.isPropertyAssignment(current) &&
      ts.isIdentifier(current.name) &&
      current.name.text === "handler"
    ) {
      let outer: ts.Node = current.parent;
      while (outer && !ts.isVariableDeclaration(outer)) outer = outer.parent;
      if (
        outer &&
        ts.isVariableDeclaration(outer) &&
        ts.isIdentifier(outer.name)
      )
        return `${outer.name.text}.handler`;
    }
    if (ts.isPropertyAssignment(current) && ts.isIdentifier(current.name))
      inner = current.name.text;
    current = current.parent;
  }
  return inner;
}

type Scan = { found: Set<string>; exempted: Set<string> };

function* productionSources(): Generator<[string, string]> {
  for (const file of new Bun.Glob("**/*.ts").scanSync(DIR)) {
    if (
      file.startsWith("_generated/") ||
      file.startsWith("schema/") ||
      /\.(test|testkit|d)\.ts$/.test(file)
    )
      continue;
    yield [file, readFileSync(join(DIR, file), "utf8")];
  }
}

function scan(sources: Iterable<[string, string]> = productionSources()): Scan {
  const found = new Set<string>();
  const exempted = new Set<string>();
  for (const [file, source] of sources) {
    if (FIXTURE_DB_IMPORT.test(source)) continue;
    const sf = ts.createSourceFile(file, source, SOURCE_OPTIONS, true);
    const record = (
      call: ts.CallExpression,
      what: string,
      payloadKeys?: Set<string>,
    ): void => {
      const fn = enclosingFunction(call);
      const entry = EXEMPT.find(
        (e) =>
          e.file === file &&
          e.fn === fn &&
          e.field === what &&
          (!e.also || (payloadKeys?.has(e.also) ?? false)),
      );
      if (entry) exempted.add(`${file}|${fn}|${what}`);
      else found.add(`${file} ${fn} ${what}`);
    };
    const inStatusWriter = file === STATUS_WRITER;
    const visit = (node: ts.Node): void => {
      if (node.kind <= ts.SyntaxKind.LastToken) return;
      if (ts.isCallExpression(node)) {
        const name = calleeName(node);
        const literalTable =
          (name === "insert" || name === "insertDaemonCommand") &&
          node.arguments.length > 0
            ? stringLiteralText(node.arguments[0])
            : null;
        if (
          name === "insert" &&
          literalTable === "conversations" &&
          !inStatusWriter &&
          file !== GATE
        )
          record(node, "raw conversations insert");
        if (
          (name === "insert" || name === "patch" || name === "replace") &&
          node.arguments[1]
        ) {
          for (const [key] of entries(node.arguments[1])) {
            const writer = DERIVED_KEYS.get(key);
            if (writer && writer !== file) record(node, `derived key ${key}`);
          }
        }
        if (
          (name === "patch" || name === "replace") &&
          !inStatusWriter &&
          node.arguments.length > 1
        ) {
          const list = entries(node.arguments[1]);
          const payloadKeys = new Set(list.map(([k]) => k));
          for (const [key, value] of list) {
            if (key === "<dynamic>") continue;
            if (key === "seat_owner_id") record(node, "seat owner write");
            if (key === "owner_device_id")
              record(node, "owner_device_id", payloadKeys);
            if (key === "status" && isStatusActive(value))
              record(node, "status active", payloadKeys);
            if (CLEARABLE.has(key) && isClear(value, sf))
              record(node, `${key} clear`, payloadKeys);
          }
        }
        if (
          name === "admitLiveOnDevice" &&
          node.arguments[2] &&
          entries(node.arguments[2]).some(
            ([key, value]) =>
              (key === "fields" || key === "patch") &&
              entries(value).some(([inner]) => inner === "seat_owner_id") &&
              (key !== "fields" || !SEAT_INSERT_FILES.has(file)),
          )
        )
          record(node, "seat owner write");
        if (CHOKEPOINTS.has(name) && !inStatusWriter) {
          const payloadArgument = INSERT_HELPERS.has(name)
            ? name === "insertStartedConversation"
              ? node.arguments[2]
              : node.arguments[1]
            : node.arguments[name === "stampConversationHide" ? 4 : 2];
          if (payloadArgument !== undefined) {
            for (const [key, value] of entries(payloadArgument)) {
              if (key === "<dynamic>") continue;
              const inner =
                name === "insertStartedConversation" && key === "extra"
                  ? entries(value)
                  : [[key, value, false] as [string, ts.Expression, boolean]];
              for (const [innerKey, innerValue] of inner) {
                if (innerKey === "<dynamic>") continue;
                if (
                  innerKey === "seat_owner_id" &&
                  (!INSERT_HELPERS.has(name) || !SEAT_INSERT_FILES.has(file))
                )
                  record(node, "seat owner write");
                if (innerKey === "owner_device_id")
                  record(node, "owner_device_id");
                if (
                  innerKey === "status" &&
                  isStatusActive(innerValue) &&
                  !INSERT_HELPERS.has(name)
                )
                  record(node, "status active");
                if (CLEARABLE.has(innerKey) && isClear(innerValue, sf))
                  record(node, `${innerKey} clear`);
              }
            }
          }
          for (const argument of node.arguments)
            for (const cast of castsIn(argument, sf)) record(node, cast);
        }
        if (
          ADMISSION_WRITERS.includes(name) &&
          !(
            file === GATE ||
            ADMISSION_CALLERS.some(
              ([callerFile, callerFn]) =>
                callerFile === file && callerFn === enclosingFunction(node),
            )
          )
        )
          record(node, "admission writer call");
        if (
          (name === "insert" && literalTable === "daemon_commands") ||
          name === "insertDaemonCommand"
        ) {
          const payload =
            literalTable === "daemon_commands"
              ? node.arguments[1]
              : node.arguments[0];
          if (file !== GATE && payload) {
            const list = entries(payload);
            const command = list.find(([k]) => k === "command")?.[1];
            if (
              command &&
              ts.isStringLiteral(unwrap(command)) &&
              START_COMMANDS.includes(
                (unwrap(command) as ts.StringLiteral).text,
              )
            )
              record(
                node,
                `${(unwrap(command) as ts.StringLiteral).text} insert`,
              );
          }
        }
      } else if (ts.isImportDeclaration(node)) {
        const module = stringLiteralText(node.moduleSpecifier);
        const gateModule = module !== null && module.endsWith(GATE_MODULE);
        const clause = node.importClause?.namedBindings;
        if (
          gateModule &&
          file !== GATE &&
          clause &&
          ts.isNamespaceImport(clause)
        )
          found.add(`${file} imports ${GATE_MODULE}`);
        if (clause && ts.isNamedImports(clause))
          for (const element of clause.elements)
            if (
              ADMISSION_WRITERS.includes(
                (element.propertyName ?? element.name).text,
              ) &&
              !ADMISSION_IMPORTERS.includes(file)
            )
              found.add(`${file} imports ${element.name.text}`);
      } else if (
        ts.isExportDeclaration(node) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.moduleSpecifier.text.endsWith(GATE_MODULE) &&
        file !== GATE
      ) {
        found.add(`${file} re-exports ${GATE_MODULE}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { found, exempted };
}

let cached: Scan | undefined;

function violations(): Scan {
  if (cached === undefined) cached = scan();
  return cached;
}

describe("the session admission guard", () => {
  test("the scan runs once, well under the test timeout", () => {
    const start = Bun.nanoseconds();
    const result = violations();
    const ms = (Bun.nanoseconds() - start) / 1e6;
    expect(ms).toBeLessThan(4500);
    expect(violations()).toBe(result);
  });

  test("every exemption names a live site and nothing else is exempted", () => {
    const result = violations();
    for (const exemption of EXEMPT)
      expect(
        result.exempted.has(
          `${exemption.file}|${exemption.fn}|${exemption.field}`,
        ),
      ).toBe(true);
    expect(result.exempted.size).toBe(EXEMPT.length);
  });

  test("the placement and revive facts are written only through the gate", () => {
    expect([...violations().found].sort()).toEqual([]);
  });

  test.each([
    [
      "insertConversationWithStatus(ctx, { seat_owner_id: owner })",
      "seat owner write",
    ],
    [
      "insertStartedConversation(ctx, owner, { extra: { seat_owner_id: owner } })",
      "seat owner write",
    ],
    [
      'stampConversationHide(ctx, id, "inbox_killed_at", at, { cloud_placement: undefined })',
      "cloud_placement clear",
    ],
  ])("the guard rejects %s", (payload, violation) => {
    const file = "unapproved-writer.ts";
    expect([
      ...scan([[file, `function write() { ${payload}; }`]]).found,
    ]).toEqual([`${file} write ${violation}`]);
  });
});

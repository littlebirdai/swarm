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
const START_COMMANDS = ["start_session", "resume_session", "fork_session"];
const GATE_MODULE = "session-admission.state";
const SOURCE_OPTIONS: ts.CreateSourceFileOptions = {
  languageVersion: ts.ScriptTarget.Latest,
  jsDocParsingMode: ts.JSDocParsingMode.ParseNone,
};
const CLEARABLE = new Set([
  "inbox_killed_at",
  "inbox_dismissed_at",
  "inbox_closed_at",
]);
const FIXTURE_DB_IMPORT = /from "\.\/testDb"/;
const INSERT_HELPERS = new Set([
  "insertConversationWithStatus",
  "insertStartedConversation",
]);
const CHOKEPOINTS = new Set([
  "patchConversationLifecycle",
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
    file: "conversationStatus.ts",
    fn: "markSessionActive.handler",
    field: "status active",
    table:
      "the conversation row: the D17 reality report of a process the daemon already runs",
  },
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

const DOCUMENTED: string[] = [
  "cliSessionActions.ts resurfaceHiddenSession inbox_dismissed_at clear",
  "cliSessionActions.ts resurfaceHiddenSession inbox_killed_at clear",
  "cloud.ts claimSharedCheckout.handler owner_device_id",
  "cloud.ts placeConversation.handler owner_device_id",
  "cloudPlacement.ts parkOnCloudHost owner_device_id",
  "conversationForks.ts forkFromMessage.handler fork_session insert",
  "conversationForks.ts forkFromMessage.handler owner_device_id",
  "conversationLifecycle.ts createConversation.handler owner_device_id",
  "conversationLifecycle.ts createQuickSession.handler owner_device_id",
  "daemonCommandUtils.ts enqueueResumeSession resume_session insert",
  "daemonCommandUtils.ts resumeConversationSession inbox_dismissed_at clear",
  "debugTmp.ts unnestSelfParented.handler inbox_dismissed_at clear",
  "devices.ts claimConversation.handler owner_device_id",
  "devices.ts claimConversationForStart.handler owner_device_id",
  "devices.ts enqueueLegacyStartSession owner_device_id",
  "devices.ts enqueueLegacyStartSession start_session insert",
  "devices.ts enqueueTargetedResume resume_session insert",
  "devices.ts performMoveSessionToDevice inbox_dismissed_at clear",
  "devices.ts performMoveSessionToDevice owner_device_id",
  "devices.ts performMoveSessionToDevice status active",
  "devices.ts performReassignToDevice inbox_dismissed_at clear",
  "devices.ts performReassignToDevice owner_device_id",
  "devices.ts performReassignToDevice resume_session insert",
  "devices.ts performReassignToDevice status active",
  "devices.ts performReparentSessionToDevice resume_session insert",
  "devices.ts setConversationOwner.handler owner_device_id",
  "dispatch.ts createSession owner_device_id",
  "executionBindings.ts abandonAmbiguousAndResendInDb inbox_dismissed_at clear",
  "executionBindings.ts abandonAmbiguousAndResendInDb inbox_killed_at clear",
  "executionBindings.ts abandonAmbiguousAndResendInDb status active",
  "executionBindings.ts activateAfterLegacyQuiescenceInDb owner_device_id",
  "executionBindings.ts activateExecutionSuccessorInDb owner_device_id",
  "executionBindings.ts beginLegacyQuiescenceInDb owner_device_id",
  "executionBindings.ts initializeFencedExecutionInDb owner_device_id",
  "forkCopy.ts emitForkDaemonCommand resume_session insert",
  "inboxFilters.ts restoreToInbox inbox_dismissed_at clear",
  "lib/edge/device-move-transition.state.ts activateRecordedDeviceMove owner_device_id",
  "lib/fenced-session-launch.state.ts enrollFreshOwnedRuntime owner_device_id",
  "lib/fenced-session-resume.state.ts requestOwnedResume inbox_closed_at clear",
  "lib/fenced-session-resume.state.ts requestOwnedResume inbox_dismissed_at clear",
  "lib/fenced-session-resume.state.ts requestOwnedResume inbox_killed_at clear",
  "lib/fenced-session-resume.state.ts requestOwnedResume status active",
  "lib/sessionRestartHelpers.ts enqueueKillAndResume resume_session insert",
  "lib/sessionRestartHelpers.ts resolveRestartTarget inbox_dismissed_at clear",
  "lib/sessionRestartHelpers.ts resolveRestartTarget inbox_killed_at clear",
  "lib/sessionRestartHelpers.ts resolveRestartTarget status active",
  "managedSessions.ts performRegisterManagedSession owner_device_id",
  "pendingMessages.ts claimPendingMessageForDaemon owner_device_id",
  "pendingMessages.ts daemonCanMutateConversation owner_device_id",
  "pendingMessages.ts daemonCanMutatePendingMessage owner_device_id",
  "pendingMessages.ts enqueuePendingMessage inbox_dismissed_at clear",
  "pendingMessages.ts enqueuePendingMessage inbox_killed_at clear",
  "pendingMessages.ts enqueuePendingMessage status active",
  "sessionControl.ts reconfigureSessionDefinition.handler owner_device_id",
  "sessionHierarchy.ts adminUnlinkSession.handler inbox_dismissed_at clear",
  "sessionThreadState.ts performSetThreadState inbox_dismissed_at clear",
  "spawn.ts spawnSessionCore owner_device_id",
  "taskSpawn.ts spawnSessionForTask as any",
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

function scan(): Scan {
  const found = new Set<string>();
  const exempted = new Set<string>();
  const files: string[] = [];
  for (const file of new Bun.Glob("**/*.ts").scanSync(DIR)) {
    if (
      file.startsWith("_generated/") ||
      file.startsWith("schema/") ||
      /\.(test|testkit|d)\.ts$/.test(file)
    )
      continue;
    files.push(file);
  }
  for (const file of files) {
    const source = readFileSync(join(DIR, file), "utf8");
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
          !inStatusWriter
        )
          record(node, "raw conversations insert");
        if (
          (name === "patch" || name === "replace") &&
          !inStatusWriter &&
          node.arguments.length > 1
        ) {
          const list = entries(node.arguments[1]);
          const payloadKeys = new Set(list.map(([k]) => k));
          for (const [key, value] of list) {
            if (key === "<dynamic>") continue;
            if (key === "owner_device_id")
              record(node, "owner_device_id", payloadKeys);
            if (key === "status" && isStatusActive(value))
              record(node, "status active", payloadKeys);
            if (CLEARABLE.has(key) && isClear(value, sf))
              record(node, `${key} clear`, payloadKeys);
          }
        }
        if (CHOKEPOINTS.has(name) && !inStatusWriter) {
          const payloadArgument = INSERT_HELPERS.has(name)
            ? name === "insertStartedConversation"
              ? node.arguments[2]
              : node.arguments[1]
            : node.arguments[2];
          if (payloadArgument !== undefined) {
            for (const [key, value] of entries(payloadArgument)) {
              if (key === "<dynamic>") continue;
              const inner =
                name === "insertStartedConversation" && key === "extra"
                  ? entries(value)
                  : [[key, value, false] as [string, ts.Expression, boolean]];
              for (const [innerKey, innerValue] of inner) {
                if (innerKey === "<dynamic>") continue;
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
          if (payload) {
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
        if (gateModule && file !== GATE)
          found.add(`${file} imports ${GATE_MODULE}`);
        const clause = node.importClause?.namedBindings;
        if (clause && ts.isNamedImports(clause))
          for (const element of clause.elements)
            if (
              ADMISSION_WRITERS.includes(element.name.text) &&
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
    expect(result.found.size).toBeGreaterThan(0);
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

  test("the documented census is exactly what the guard finds", () => {
    const result = violations();
    expect([...result.found].sort()).toEqual([...DOCUMENTED].sort());
  });

  test.failing(
    "the placement and revive facts are written only through the gate",
    () => {
      expect([...violations().found].sort()).toEqual([]);
    },
  );
});

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const allowed: Record<string, string> = {
  "anchors.ts": "session projection",
  "assistant/turns.ts": "hosted registry report arguments",
  "lib/chat-rows.reads.ts": "chat reply status projection",
  "chat.ts": "chat message replies",
  "chatSessionReplies.ts": "chat message replies",
  "cliSessionClassifier.ts": "session projection",
  "cliInbox.ts": "session projections",
  "cliSearch.ts": "session projections",
  "cliFeed.ts": "session projections",
  "cliSessionActions.ts": "session projections",
  "comments.ts": "comment replies",
  "conversationFavorites.ts": "session projections",
  "conversationFeeds.ts": "session projections",
  "conversationForks.ts": "session projections",
  "conversationLifecycle.ts": "session projections",
  "conversationList.ts": "session projections",
  "conversationLookup.ts": "session projections",
  "conversationMetadata.ts": "session projections",
  "conversationNav.ts": "session projections",
  "conversationProjects.ts": "session projections",
  "conversationReads.ts": "session projections",
  "conversationSharing.ts": "session projections",
  "conversationStatus.ts": "session projections",
  "inboxLiveness.ts": "session projections",
  "inboxLists.ts": "session projections",
  "inboxShelves.ts": "session projections",
  "lib/conversationChildHelpers.ts": "session projections",
  "lib/conversationHelpers.ts": "session projections",
  "lib/inboxCompute.ts": "session projections",
  "lib/inboxEnrich.ts": "session projections",
  "lib/inboxLivenessPlacement.ts": "session projections",
  "lib/inboxLivenessState.ts": "session projections",
  "lib/inboxMaps.ts": "session projections",
  "lib/inboxScan.ts": "session projections",
  "lib/sessionRestartHelpers.ts": "session projections",
  "sessionControl.ts": "session projections",
  "sessionHierarchy.ts": "session projections",
  "sessionRestart.ts": "session projections",
  "sessionSearch.ts": "session projections",
  "sessionThreadState.ts": "session projections",
  "daemonLogs.ts": "user heartbeat projection",
  "debugTmp.ts": "session debug projection",
  "decisionThread.ts": "decision thread replies",
  "decisionThreadBackfill.ts": "decision thread replies",
  "lib/closeAside.ts": "session classification",
  "lib/conversationCommentRows.ts": "comment reply projection",
  "lib/sessionHeartbeat.ts": "session heartbeat reads and maintenance",
  "lib/sessionStatusWriter.ts": "session status writes",
  "managedSessions.ts": "wire shapes and registration heartbeats",
  "managedSessionsList.ts": "session projection",
  "pendingMessages.ts": "session readiness classification",
  "plans.ts": "session projection",
  "schema/accounts.tables.ts": "user heartbeat field",
  "schema/chat.tables.ts": "chat reply status field",
  "schema/conversations.tables.ts": "session status fields",
  "schema/managed-sessions.tables.ts": "session registry and heartbeat fields",
  "schema/messages.tables.ts": "comment reply status field",
  "schema/pull-requests.tables.ts": "pull request comment and snapshot fields",
  "schema/tasks.tables.ts": "task heartbeat field",
  "sessionMigrations.ts": "session migration projections",
  "slackSchema.ts": "Slack sync heartbeat field",
  "slackSync.ts": "Slack sync heartbeat writes",
  "taskExecution.ts": "task heartbeat writes",
  "taskWebList.ts": "task session projections",
  "treeSnapshots.ts": "snapshot turn identity",
  "users.ts": "user heartbeat writes and projections",
};

const fields =
  "(?:agent_status(?:_updated_at|_write_at|_boundary|_probe)?|turn_completed_at|hosted_stop|hibernated_at|last_heartbeat|heartbeat_at)";
const bracket = `\\[\\s*["'\`]${fields}["'\`]\\s*\\]`;
const keyOrAssignment = new RegExp(
  `(?<![\\w$.])(?:\\b${fields}\\b|["']${fields}["']|${bracket})\\s*:|(?:\\.\\s*${fields}\\b|${bracket})\\s*=(?!=|>)`,
);

test("distinctive session status fields stay in known files", () => {
  const unexpected: string[] = [];
  for (const file of new Bun.Glob("**/*.ts").scanSync(import.meta.dir)) {
    if (
      file.startsWith("_generated/") ||
      /\.(test|testkit|d)\.ts$/.test(file) ||
      Object.hasOwn(allowed, file)
    )
      continue;
    const source = readFileSync(join(import.meta.dir, file), "utf8");
    const code = source.replace(/\/\*[\s\S]*?\*\/|(?:^|\s)\/\/.*$/gm, "");
    if (keyOrAssignment.test(code)) unexpected.push(file);
  }
  expect(unexpected.sort()).toEqual([]);
});

function patchKeys(payload: ts.Expression): string[] {
  if (
    ts.isParenthesizedExpression(payload) ||
    ts.isAsExpression(payload) ||
    ts.isSatisfiesExpression(payload)
  )
    return patchKeys(payload.expression);
  if (ts.isConditionalExpression(payload))
    return [...patchKeys(payload.whenTrue), ...patchKeys(payload.whenFalse)];
  if (!ts.isObjectLiteralExpression(payload))
    return [`dynamic(${payload.getText()})`];
  return payload.properties.flatMap((property) => {
    if (ts.isSpreadAssignment(property)) return patchKeys(property.expression);
    const name = property.name;
    if (name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name)))
      return [name.text];
    if (name && ts.isComputedPropertyName(name))
      return [
        ts.isStringLiteralLike(name.expression)
          ? name.expression.text
          : `dynamic(${name.getText()})`,
      ];
    return [];
  });
}

function patchScope(node: ts.Node): string {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isFunctionDeclaration(parent) && parent.name)
      return parent.name.text;
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name))
      return parent.name.text;
  }
  return "";
}

function isNonConversationDispatchFallback(
  file: string,
  call: ts.CallExpression,
): boolean {
  if (file !== "dispatch.ts" || patchScope(call) !== "applyPatches")
    return false;
  if (
    call.arguments[0]?.getText() !== "documentId" ||
    call.arguments[1]?.getText() !== "finalSafe"
  )
    return false;
  const statement = call.parent.parent;
  const block = statement.parent;
  const branch = block.parent;
  if (
    !ts.isBlock(block) ||
    !ts.isIfStatement(branch) ||
    branch.elseStatement !== block ||
    branch.expression.getText() !== 'table === "conversations"' ||
    !ts.isBlock(branch.thenStatement)
  )
    return false;
  const write = branch.thenStatement.statements[0];
  if (
    branch.thenStatement.statements.length !== 1 ||
    !ts.isExpressionStatement(write) ||
    !ts.isAwaitExpression(write.expression)
  )
    return false;
  const writer = write.expression.expression;
  return (
    ts.isCallExpression(writer) &&
    writer.expression.getText() === "patchConversationLifecycle" &&
    writer.arguments[0]?.getText() === "ctx" &&
    writer.arguments[1]?.getText() === 'documentId as Id<"conversations">' &&
    writer.arguments[2]?.getText() === "finalSafe"
  );
}

type PatchSite = {
  readonly scope: string;
  readonly target: string;
  readonly keys: readonly string[];
};

const parsedPatchSites = new Map<string, readonly PatchSite[]>();

function scanFilePatchSites(file: string): readonly PatchSite[] {
  const cached = parsedPatchSites.get(file);
  if (cached) return cached;
  const text = readFileSync(join(import.meta.dir, file), "utf8");
  if (!text.includes(".patch(")) {
    parsedPatchSites.set(file, []);
    return [];
  }
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const sites: PatchSite[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "patch" &&
      ((ts.isPropertyAccessExpression(node.expression.expression) &&
        node.expression.expression.name.text === "db") ||
        (ts.isIdentifier(node.expression.expression) &&
          node.expression.expression.text === "db")) &&
      !isNonConversationDispatchFallback(file, node)
    ) {
      const payload = node.arguments.at(-1);
      if (payload) {
        sites.push({
          scope: patchScope(node),
          target: node.arguments[0].getText(source),
          keys: [...new Set(patchKeys(payload))],
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  parsedPatchSites.set(file, sites);
  return sites;
}

function directPatches(file: string, fields: RegExp, includeDynamic = true) {
  const sites: string[] = [];
  for (const site of scanFilePatchSites(file)) {
    const matched = site.keys.filter(
      (name) =>
        (includeDynamic && name.startsWith("dynamic(")) || fields.test(name),
    );
    if (matched.length)
      sites.push(
        `${file} ${site.scope} ${site.target}: ${matched.sort().join(", ")}`,
      );
  }
  return sites;
}

test("moved pending status patches go through the status writer", () => {
  const fields = /^(?:status|delivered_at|delivery_status)$/;
  const files = [
    "managedSessions.ts",
    "pendingMessageWrites.ts",
    "pendingMessages.ts",
    "orgRoles.ts",
  ];
  expect(files.flatMap((file) => directPatches(file, fields)).sort()).toEqual([
    "managedSessions.ts performRegisterManagedSession existing._id: dynamic(backendPatch(args)), dynamic(lease)",
    "managedSessions.ts performRegisterManagedSession id: dynamic(lease)",
    "orgRoles.ts applyProjectLead project._id: dynamic(patch)",
    "orgRoles.ts performBackfillSeatedHeads standing._id: dynamic(seatTitlePatch(standing, role.name))",
    "orgRoles.ts performPauseRoleCore role._id: status",
    "orgRoles.ts performProvisionRoleCore role._id: dynamic(patch)",
    "orgRoles.ts performRestartRole retiring._id: status",
    "orgRoles.ts performResumeRoleCore role._id: status",
    "orgRoles.ts performRetireRoleCore role._id: status",
    "orgRoles.ts setRoleSwitch role._id: dynamic([field])",
    "orgRoles.ts updateRole role._id: dynamic(patch)",
  ]);
});

test("no Convex source file directly patches conversation lifecycle placement fields", () => {
  const fields =
    /^(?:execution_stopped|inbox_(?:closed_at|stash_hidden|dismissed_at|stashed_at|pinned_at|adopted_at|snoozed_until|deferred_at|killed_at)|thread_state(?:_\w+)?)$/;
  const files = [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir)]
    .filter(
      (file) =>
        !file.startsWith("_generated/") &&
        !/\.(test|testkit|d)\.ts$/.test(file) &&
        file !== "lib/sessionStatusWriter.ts" &&
        file !== "lib/sessionStarts.ts",
    )
    .sort();
  expect(
    files.flatMap((file) => directPatches(file, fields, false)).sort(),
  ).toEqual([]);
});

test("conversation db.patch calls never write status or unexpected dynamic payloads", () => {
  const fields = /^(?:status|execution_stopped)$/;
  const files = [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir)]
    .filter(
      (file) =>
        !file.startsWith("_generated/") &&
        !/\.(test|testkit|d)\.ts$/.test(file) &&
        file !== "lib/sessionStatusWriter.ts",
    )
    .sort();
  const sites = files
    .flatMap((file) => directPatches(file, fields, true))
    .filter((entry) => {
      const target = entry.split(": ")[0]?.split(" ").slice(2).join(" ") ?? "";
      return /(?:conv|conversation|Id<"conversations">)/i.test(target);
    })
    .sort();
  expect(sites).toEqual([
    "accountSwitch.ts acknowledgeBlocked convId: dynamic(BLOCKED_FLAG_CLEAR)",
    "accountSwitch.ts dismissSkippedWorkers conv._id: dynamic(BLOCKED_FLAG_CLEAR)",
    "anchors.ts provisionStandingAgent conversationId: dynamic(markers)",
    "approvalDecisions.ts registerRun conversationId: dynamic(launchFields)",
    'conversationForks.ts makeForkCtx id as Id<"conversations">: dynamic(patch)',
    "conversationMetadata.ts setConversationIcon args.conversation_id: dynamic(patch)",
    "conversationMetadata.ts updateProjectPath conversation._id: dynamic(patch)",
    "conversationMetadata.ts updateSessionId args.conversation_id: dynamic(patch)",
    "conversationStatus.ts updateGitState convId: dynamic(next)",
    "devices.ts claimConversation convId: dynamic(await unparkForMove(ctx, conv, device))",
    "devices.ts setConversationOwner args.conversation_id: dynamic(await unparkForMove(ctx, conv, device))",
    "idleSummary.ts performSetIdleSummary args.conversation_id: dynamic(patch)",
    "lib/conversationVisibility.ts patchConversationVisibility conversation._id: dynamic(drop.patch), dynamic(updates)",
    "messages.ts addMessage args.conversation_id: dynamic(convPatch)",
    "messages.ts writeMessageBatch args.conversation_id: dynamic(convPatch)",
    "sessionControl.ts reconfigureSessionDefinition args.conversation_id: dynamic(patch)",
    "sessionControl.ts switchSessionAgent conv._id: dynamic(patch)",
    "titleGeneration.ts setTitleAndSubtitle args.conversation_id: dynamic(patch)",
  ]);
});

test("moved inbox placement and thread pin patches go through the status writer", () => {
  const fields =
    /^(?:inbox_(?:closed_at|stash_hidden|dismissed_at|stashed_at|pinned_at|adopted_at|snoozed_until|deferred_at|killed_at)|thread_state(?:_\w+)?)$/;
  const files = [
    "agentTasks.ts",
    "anchors.ts",
    "conversationForks.ts",
    "conversationLifecycle.ts",
    "conversationMetadata.ts",
    "conversationNav.ts",
    "conversationStatus.ts",
    "daemonCommandUtils.ts",
    "debugTmp.ts",
    "dispatch.ts",
    "executionBindings.ts",
    "favoriteViewWrites.ts",
    "inboxFilters.ts",
    "lib/agentTaskRows.ts",
    "lib/orgSessionFiling.ts",
    "migrations.ts",
    "sessionControl.ts",
    "sessionGoals.ts",
    "sessionOwnership.ts",
  ];
  expect(files.flatMap((file) => directPatches(file, fields)).sort()).toEqual([
    "agentTasks.ts matchTaskTriggers task._id: dynamic(patch)",
    "anchors.ts provisionStandingAgent args.role!.adopt._id: dynamic(seat), dynamic(seatTitlePatch(args.role!.adopt, name))",
    "anchors.ts provisionStandingAgent conversationId: dynamic(markers)",
    'anchors.ts updateAnchor anchor.bot_user_id as Id<"users">: dynamic(botPatch)',
    "anchors.ts updateAnchor args.anchor_id: dynamic(patch)",
    'conversationForks.ts makeForkCtx id as Id<"conversations">: dynamic(patch)',
    "conversationLifecycle.ts createConversation existing._id: dynamic(patch)",
    "conversationMetadata.ts setConversationIcon args.conversation_id: dynamic(patch)",
    "conversationMetadata.ts updateProjectPath conversation._id: dynamic(patch)",
    "conversationMetadata.ts updateSessionId args.conversation_id: dynamic(patch)",
    "conversationNav.ts backfillNavPromptsPage m._id: dynamic(nav)",
    "conversationStatus.ts updateGitState convId: dynamic(next)",
    "dispatch.ts SIDE_EFFECTS doc._id: dynamic(updates)",
    "dispatch.ts applyPatches existing._id: dynamic(merged)",
    "executionBindings.ts requestExecutionSuccessorInDb head._id: dynamic(headPatch)",
    "lib/agentTaskRows.ts patchTask task._id: dynamic(patch)",
    "migrations.ts canonicalizeRepositoryNames row._id: dynamic([field])",
    "sessionControl.ts reconfigureSessionDefinition args.conversation_id: dynamic(patch)",
    "sessionControl.ts switchSessionAgent conv._id: dynamic(patch)",
    "sessionGoals.ts performGoalControl goal._id: dynamic(GOAL_RESUME_RESET)",
  ]);
});

test("epoch and recovery writers are confined to their transitions", () => {
  const files = [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir)].filter(
    (file) =>
      !file.startsWith("_generated/") && !/\.(test|testkit|d)\.ts$/u.test(file),
  );
  const fields =
    /^(?:current_epoch|pending_recovery_mint|restart_request_ids)$/u;
  expect(
    files.flatMap((file) => directPatches(file, fields, false)).sort(),
  ).toEqual([
    "lib/execution-binding.state.ts setCurrentExecutionEpoch head._id: current_epoch",
    "lib/fenced-session-resume.state.ts requestOwnedResume head._id: pending_recovery_mint",
    "lib/fenced-session-resume.state.ts requestOwnedResume head._id: restart_request_ids",
    "lib/owned-epoch.state.ts mintExecutionEpoch head._id: pending_recovery_mint",
  ]);
});

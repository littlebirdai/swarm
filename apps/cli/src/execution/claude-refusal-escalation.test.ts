import { expect, test } from "bun:test";
import type { Id } from "../../../server/convex/_generated/dataModel";
import { unfencedClaudeHook } from "./approval-decision-client";
import { claudeTerminalApprovalSettings } from "./approval-launch";
import { sdkApprovalHooks } from "../claudeSdk/approval-hook";

type Run = Parameters<typeof unfencedClaudeHook>[0];
type Request = Parameters<Run["decide"]>[0];
type Answer = Awaited<ReturnType<Run["wait"]>>;

const signal = new AbortController().signal;
const workspace = { cwd: process.cwd() };
const version = { team: 0, user: 0, device: 0 };

function fakeRun(answers: Answer[] = []) {
  const requests: Request[] = [];
  const run: Run = {
    conversation_id: "conversation" as Id<"conversations">,
    run_id: "run",
    channel: "structured",
    decide: async (request) => {
      requests.push(request);
      if (request.stage === "pre_check")
        return {
          outcome: "defer",
          reason: "agent_decides",
          policy_version: version,
        };
      return {
        outcome: "ask",
        reason: "policy",
        policy_version: version,
        card_id: "card" as Id<"pending_permissions">,
      };
    },
    wait: async () => answers.shift(),
    end: async () => true,
  };
  return { run, requests };
}

function hook(
  run: Run,
  event: string,
  input: Record<string, unknown> = { command: "rm -rf build" },
  mode = "auto",
) {
  return unfencedClaudeHook(
    run,
    {
      hook_event_name: event,
      session_id: "claude-session",
      permission_mode: mode,
      tool_name: "Bash",
      tool_input: input,
      tool_use_id: `tool-${event}`,
      ...(event === "PermissionDenied" && {
        reason: "The classifier refused this command.",
      }),
    },
    workspace,
    signal,
  );
}

const retry = {
  hookSpecificOutput: { hookEventName: "PermissionDenied", retry: true },
};
const ask = {
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "ask",
  },
};

test("an auto-mode classifier refusal asks the person once on the retry", async () => {
  const { run } = fakeRun();
  expect(await hook(run, "PreToolUse")).toEqual({});
  expect(await hook(run, "PermissionDenied")).toEqual(retry);
  expect(await hook(run, "PreToolUse")).toEqual(ask);
  expect(await hook(run, "PreToolUse")).toEqual({});
});

test("the escalation key does not depend on the order of input keys", async () => {
  const { run } = fakeRun();
  expect(
    await hook(run, "PermissionDenied", { command: "ls", timeout: 5 }),
  ).toEqual(retry);
  expect(await hook(run, "PreToolUse", { timeout: 5, command: "ls" })).toEqual(
    ask,
  );
});

test("a call the person denied is never asked again", async () => {
  const { run } = fakeRun([{ type: "deny", message: "No." }]);
  expect(await hook(run, "PermissionDenied")).toEqual(retry);
  expect(await hook(run, "PreToolUse")).toEqual(ask);
  expect(await hook(run, "PermissionRequest")).toMatchObject({
    hookSpecificOutput: { decision: { behavior: "deny" } },
  });
  expect(await hook(run, "PermissionDenied")).toEqual({});
  expect(await hook(run, "PreToolUse")).toEqual({});
  expect(await hook(run, "PermissionDenied")).toEqual({});
  expect(await hook(run, "PreToolUse")).toEqual({});
});

test("a call the classifier refuses again after its escalation is not asked again", async () => {
  const { run } = fakeRun([{ type: "allow" }]);
  expect(await hook(run, "PermissionDenied")).toEqual(retry);
  expect(await hook(run, "PreToolUse")).toEqual(ask);
  expect(await hook(run, "PermissionRequest")).toMatchObject({
    hookSpecificOutput: { decision: { behavior: "allow" } },
  });
  expect(await hook(run, "PermissionDenied")).toEqual({});
  expect(await hook(run, "PreToolUse")).toEqual({});
});

test("a refusal that comes back before its retry is not escalated twice", async () => {
  const { run } = fakeRun();
  expect(await hook(run, "PermissionDenied")).toEqual(retry);
  expect(await hook(run, "PermissionDenied")).toEqual({});
  expect(await hook(run, "PreToolUse")).toEqual({});
});

test("an approved escalation does not apply to another call", async () => {
  const { run } = fakeRun([{ type: "allow" }]);
  expect(await hook(run, "PermissionDenied")).toEqual(retry);
  expect(await hook(run, "PreToolUse", { command: "pwd" })).toEqual({});
  expect(await hook(run, "PreToolUse")).toEqual(ask);
  expect(await hook(run, "PermissionRequest")).toMatchObject({
    hookSpecificOutput: { decision: { behavior: "allow" } },
  });
  expect(await hook(run, "PreToolUse")).toEqual({});
});

test("a policy decision on the retry wins over the escalation", async () => {
  const { run, requests } = fakeRun();
  run.decide = async (request) => {
    requests.push(request);
    return { outcome: "deny", reason: "policy", policy_version: version };
  };
  expect(await hook(run, "PermissionDenied")).toEqual(retry);
  expect(await hook(run, "PreToolUse")).toMatchObject({
    hookSpecificOutput: { permissionDecision: "deny" },
  });
  expect(await hook(run, "PermissionDenied")).toEqual({});
});

test.each(["default", "acceptEdits", "plan", "dontAsk", "bypassPermissions"])(
  "a refusal in %s mode is not escalated",
  async (mode) => {
    const { run } = fakeRun();
    expect(await hook(run, "PermissionDenied", undefined, mode)).toEqual({});
    expect(await hook(run, "PreToolUse", undefined, mode)).toEqual({});
  },
);

test.each(["default", "acceptEdits", "plan", "dontAsk", "bypassPermissions"])(
  "a pending refusal is not escalated after switching to %s mode",
  async (mode) => {
    const { run } = fakeRun();
    expect(await hook(run, "PermissionDenied", undefined, "auto")).toEqual(
      retry,
    );
    expect(await hook(run, "PreToolUse", undefined, mode)).toEqual({});
    expect(await hook(run, "PreToolUse", undefined, "auto")).toEqual({});
  },
);

test("refusals past the session limit are not escalated, and earlier denials stay", async () => {
  const { run } = fakeRun([{ type: "deny" }]);
  expect(await hook(run, "PermissionDenied", { command: "first" })).toEqual(
    retry,
  );
  expect(await hook(run, "PreToolUse", { command: "first" })).toEqual(ask);
  await hook(run, "PermissionRequest", { command: "first" });
  for (let index = 1; index < 256; index++)
    expect(
      await hook(run, "PermissionDenied", { command: `call ${index}` }),
    ).toEqual(retry);
  expect(await hook(run, "PermissionDenied", { command: "over" })).toEqual({});
  expect(await hook(run, "PreToolUse", { command: "over" })).toEqual({});
  expect(await hook(run, "PermissionDenied", { command: "first" })).toEqual({});
});

test("session end clears the escalation state", async () => {
  const { run } = fakeRun();
  expect(await hook(run, "PermissionDenied")).toEqual(retry);
  await hook(run, "SessionEnd");
  expect(await hook(run, "PreToolUse")).toEqual({});
});

test("the SDK session sends classifier refusals to the approval hook", () => {
  const hooks = sdkApprovalHooks({
    conversationId: "conversation",
    sessionId: "claude-session",
    resume: false,
    cwd: process.cwd(),
    executable: "claude",
    args: [],
    env: {},
  }).hooks;
  expect(hooks?.PermissionDenied?.[0]?.hooks).toHaveLength(1);
});

test("the terminal session sends classifier refusals to the approval hook", () => {
  const settings = claudeTerminalApprovalSettings(
    {},
    {
      preCheck: "pre",
      permission: "permission",
      elicitation: "elicitation",
      refused: "refused",
      end: "end",
    },
  );
  expect(settings.hooks.PermissionDenied).toEqual([
    {
      matcher: "*",
      hooks: [{ type: "command", command: "refused", timeout: 60 }],
    },
  ]);
});

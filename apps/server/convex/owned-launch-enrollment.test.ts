import { expect, test } from "bun:test";
import { registerFixtureBoot } from "../test-helpers/execution-boot.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import {
  boot,
  machine,
  setupRunLease,
} from "../test-helpers/run-lease.testkit";
import type { Id } from "./_generated/dataModel";
import { executionRequestWire } from "./lib/execution-binding.state";
import {
  enrollLocalOwnedLaunch,
  launchDispatchedSession,
  launchFencedSuccessor,
  type FreshLaunch,
} from "./lib/fenced-session-launch.state";

async function launchFixture(roots: string[] = ["/fixture"]) {
  const f = await setupRunLease();
  const ids = await f.t.run(async ({ db }) => {
    const rows = fixtureRows(db, "owned launch enrollment");
    await rows.device(f.owner, {
      device_id: machine,
      last_seen: Date.now(),
      local_project_roots: roots,
    });
    const caller = await rows.user();
    const conversation = await rows.conversation(f.owner, {
      agent_type: "claude_code",
      status: "active",
    });
    await db.patch(conversation, {
      project_path: undefined,
      git_root: undefined,
      owner_device_id: undefined,
      execution_protocol_state: undefined,
    });
    return { caller, conversation };
  });
  await registerFixtureBoot(f.t, {
    owner_device_id: machine,
    daemon_boot_id: boot,
    api_token: f.bearer,
    owned_agents: ["claude", "codex"],
  });
  const inspect = () =>
    f.t.run(async ({ db }) => ({
      conversation: await db.get(ids.conversation),
      head: await db
        .query("conversation_execution_heads")
        .withIndex("by_conversation", (q) =>
          q.eq("conversation_id", ids.conversation),
        )
        .unique(),
      binding: await db
        .query("execution_bindings")
        .filter((q) => q.eq(q.field("conversation_id"), ids.conversation))
        .unique(),
      commands: await db.query("daemon_commands").collect(),
    }));
  const enroll = (start: Partial<FreshLaunch>) =>
    f.t.run((ctx) =>
      enrollLocalOwnedLaunch(ctx, f.owner, {
        conversationId: ids.conversation,
        agentType: "claude",
        targetDeviceId: machine,
        ...start,
      }),
    );
  return { ...f, ...ids, inspect, enroll };
}

function expectFenced(
  state: Awaited<
    ReturnType<Awaited<ReturnType<typeof launchFixture>>["inspect"]>
  >,
  owner: Id<"users">,
) {
  expect(state.conversation?.execution_protocol_state).toBe("fenced");
  expect(state.head).toMatchObject({
    protocol_state: "fenced",
    current_epoch: 1,
  });
  expect(state.binding).toMatchObject({
    owner_user_id: owner,
    owner_device_id: machine,
    daemon_boot_id: boot,
    requested_agent: "claude",
    transport: "sdk",
  });
  expect(state.commands).toEqual([]);
}

test("an agent definition launch enrolls on the owned rail with its model, effort and isolation", async () => {
  const f = await launchFixture();
  const result = await f.enroll({
    projectPath: "/fixture/app",
    definition: {
      name: "reviewer",
      description: "Reviews changes",
      model: "opus",
      effort: "high",
      isolated: true,
      system_prompt: "Review carefully",
    },
  });
  expect(result).toEqual({ outcome: "enrolled" });
  const state = await f.inspect();
  expectFenced(state, f.owner);
  expect(state.binding).toMatchObject({
    project_path: "/fixture/app",
    effort: "high",
    isolation: { isolated: true },
  });
  expect(state.binding?.model).toBeTruthy();
});

test("an agent definition's tools, prompt and read-only mode reach the fenced target and survive a restart", async () => {
  const f = await launchFixture();
  const definition = {
    name: "auditor",
    description: "Reads and reports",
    tools: ["Read", "Grep"],
    disallowed_tools: ["WebFetch"],
    system_prompt: "Report only.",
    prompt_mode: "replace" as const,
    mode: "propose" as const,
  };
  expect(await f.enroll({ projectPath: "/fixture/app", definition })).toEqual({
    outcome: "enrolled",
  });
  const stored = {
    tools: ["Read", "Grep"],
    disallowed_tools: ["WebFetch"],
    system_prompt: "Report only.",
    prompt_mode: "replace" as const,
    mode: "propose" as const,
  };
  const state = await f.inspect();
  expect(state.binding?.definition_policy).toEqual(stored);
  expect(executionRequestWire(state.binding).configuration).toEqual({
    revision: 1,
    model: state.binding?.model,
    effort: undefined,
    definition: {
      tools: ["Read", "Grep"],
      disallowedTools: ["WebFetch"],
      systemPrompt: "Report only.",
      promptMode: "replace",
      mode: "propose",
    },
  });
  expect(
    await f.t.run((ctx) =>
      launchFencedSuccessor(ctx, f.owner, {
        conversationId: f.conversation,
        agentType: "claude",
        targetDeviceId: machine,
      }),
    ),
  ).toBe("enrolled");
  expect((await f.inspect()).head?.successor_intent?.definition_policy).toEqual(
    stored,
  );
});

test("a team runner launch for another caller enrolls under the runner's machine and boot", async () => {
  const f = await launchFixture();
  const result = await f.enroll({
    projectPath: "/fixture/app",
    callerUserId: f.caller,
  });
  expect(result).toEqual({ outcome: "enrolled" });
  expectFenced(await f.inspect(), f.owner);
});

test("a dispatched launch, as a chat hand-off uses, enrolls on the owned rail", async () => {
  const f = await launchFixture();
  const outcome = await f.t.run(async (ctx) => {
    const conversation = await ctx.db.get(f.conversation);
    return await launchDispatchedSession(ctx, {
      userId: f.caller,
      runnerUserId: f.owner,
      conversationId: f.conversation,
      freshPlacement: undefined as never,
      daemonType: "claude",
      projectPath: "/fixture/app",
      createdAt: conversation!.started_at,
      opts: { target_device_id: machine },
    });
  });
  expect(outcome).toBe("enrolled");
  expectFenced(await f.inspect(), f.owner);
});

test("a launch with no project folder runs in the machine's project root", async () => {
  const f = await launchFixture(["/fixture"]);
  expect(await f.enroll({})).toEqual({ outcome: "enrolled" });
  const state = await f.inspect();
  expectFenced(state, f.owner);
  expect(state.binding?.project_path).toBe("/fixture");
});

test("a launch with no project folder on a machine with no known root fails with a session error", async () => {
  const f = await launchFixture([]);
  expect(await f.enroll({})).toEqual({ outcome: "failed" });
  const state = await f.inspect();
  expect(state.conversation).toMatchObject({ status: "completed" });
  expect(state.conversation?.session_error).toContain(
    "No project folder is known",
  );
  expect(state.head).toBeNull();
  expect(state.commands).toEqual([]);
});

import { expect, test } from "bun:test";
import type { FunctionReturnType } from "convex/server";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { act } from "react";
import { flushSyncPublishes } from "../../../store/syncTransaction";
import { mountWeb } from "../../../test-helpers/mountWeb";
import { pending } from "../../../test-helpers/testConvex";
import { ConversationView } from "../../conversation-view";
import type { ConversationData } from "../types";

const conversationId = "d".repeat(32) as Id<"conversations">;
const ownerId = "u".repeat(32) as Id<"users">;
const otherId = "o".repeat(32) as Id<"users">;

type WorkflowRunRow = NonNullable<
  FunctionReturnType<typeof api.workflow_runs.get>
>;

function makeWorkflowRun(
  runId: Id<"workflow_runs">,
  overrides: Record<string, unknown> = {},
): WorkflowRunRow {
  const now = Date.now();
  return {
    _id: runId,
    _creationTime: now,
    user_id: ownerId,
    status: "completed",
    node_statuses: [],
    created_at: now,
    updated_at: now,
    task_short_id: undefined,
    task_title: undefined,
    plan_short_id: undefined,
    workflow_name: "Deploy pipeline",
    workflow_slug: undefined,
    takes_change: false,
    workflow_label: undefined,
    current_node_label: undefined,
    gate_decision_short_id: undefined,
    gate_decision_status: undefined,
    gate_answer: undefined,
    line_outcome: undefined,
    superseded: null,
    ...overrides,
  };
}

function makeConversation(
  overrides: Partial<ConversationData> = {},
): ConversationData {
  return {
    _id: conversationId,
    user_id: ownerId,
    short_id: "cx-dock1",
    title: "Composer dock check",
    agent_type: "claude",
    status: "active",
    thread_state: "Waiting on user confirmation",
    thread_state_at: Date.now(),
    thread_state_msg_count: 2,
    thread_state_status: "paused",
    message_count: 2,
    fork_children: [
      {
        _id: "f".repeat(32),
        title: "Fork child",
        started_at: 10_000,
        username: "test",
      },
    ],
    messages: [
      {
        _id: "msg-1",
        timestamp: 10_000,
        role: "user",
        content: "Start task",
      },
      {
        _id: "msg-2",
        timestamp: 11_000,
        role: "assistant",
        content: "Ready",
      },
    ],
    ...overrides,
  };
}

function setupBackend(
  backend: Parameters<
    NonNullable<Parameters<typeof mountWeb>[1]>["setup"] & Function
  >[0],
  store: Parameters<
    NonNullable<Parameters<typeof mountWeb>[1]>["setup"] & Function
  >[1],
  user = ownerId,
) {
  store.syncTable("currentUser", { _id: user });
  for (const query of [
    api.transcripts.webCallsForConversation,
    api.devices.listDevices,
    api.sessionAdopt.getAdoptState,
    api.sessionOwnership.listOwners,
    api.conversationNav.getUserMessages,
    api.commentTwins.conversationComments,
    api.pendingMessages.getConversationPendingMessage,
    api.messages.getConversationImages,
    api.conversationPages.list,
    api.taskReads.webListByConversation,
    api.docSync.getPresence,
    api.sessionGoals.forConversation,
    api.guestSuggestions.listPending,
    api.quoteDrafts.listForConversation,
    api.externalEvents.listForConversation,
    api.workflows.webList,
    api.workflow_runs.get,
    api.permissions.getPendingPermissions,
    api.permissions.getObservedFencedTurn,
    api.participants.requests,
    api.participants.mine,
    api.teamSuggestions.listMine,
    api.commits.getCommitsForConversation,
    api.pull_requests.getPRsForConversation,
    api.pull_requests.sessionCardPRs,
    api.users.getMySkills,
    api.accountSwitch.listAccountProfiles,
    api.conversationTrees.getConversationTree,
  ]) {
    backend.set(query, pending);
  }
  backend.mutation(api.users.requestTerminalEndpoints, {
    commands: [],
  });
  backend.mutation(api.docSync.updatePresence, null);
  backend.mutation(api.docSync.removePresence, null);
}

function adoptState(
  allowed: boolean,
): FunctionReturnType<typeof api.sessionAdopt.getAdoptState> {
  return {
    _id: makeConversation()._id,
    state: { phase: allowed ? "owned" : "observed", adoptEpoch: 0 },
    canInjectRemoteInput: allowed
      ? { allowed: true }
      : { allowed: false, reason: "watch_only_no_inject" },
    offeredOwnedAgents: [],
    canDismiss: true,
  };
}

test("ConversationComposerDock keeps the composer closed until remote input is admitted", async () => {
  const ui = await mountWeb(
    <ConversationView
      conversation={makeConversation()}
      backHref="/"
      initialDensity="full"
      autoFocusInput={false}
    />,
    {
      authenticated: true,
      dispatch: true,
      setup: (backend, store) => setupBackend(backend, store),
    },
  );
  expect(ui.container.querySelector("[data-sv-composer] textarea")).toBeNull();
  await act(async () => {
    ui.backend.set(api.sessionAdopt.getAdoptState, adoptState(true));
  });
  await act(async () => flushSyncPublishes());
  expect(
    ui.container.querySelector("[data-sv-composer] textarea"),
  ).not.toBeNull();
});

test("ConversationComposerDock mounts MessageInput, thread state panel, and fork map tray for the owner", async () => {
  const ui = await mountWeb(
    <ConversationView
      conversation={makeConversation()}
      backHref="/"
      initialDensity="full"
      autoFocusInput={false}
    />,
    {
      authenticated: true,
      dispatch: true,
      setup: (backend, store) => {
        setupBackend(backend, store);
        backend.set(api.sessionAdopt.getAdoptState, adoptState(true));
      },
    },
  );

  expect(ui.container.querySelector("textarea")).not.toBeNull();
  const threadState = ui.container.querySelector("[data-cc-thread-state]");
  expect(threadState).not.toBeNull();
  expect(threadState!.textContent).toContain("Waiting on user confirmation");
  expect(threadState!.closest("[data-sv-composer]")).not.toBeNull();

  const branchBtn = ui.container.querySelector<HTMLButtonElement>(
    "[data-sv-composer] [data-branch-map-toggle]",
  );
  expect(branchBtn).not.toBeNull();
  await act(async () => {
    branchBtn!.click();
  });
  expect(ui.container.textContent).toContain("Fork child");
  await act(async () => {
    ui.backend.set(api.sessionAdopt.getAdoptState, adoptState(false));
  });
  await act(async () => flushSyncPublishes());
  expect(ui.container.textContent).toContain("Watch-only");
  expect(
    ui.container.querySelector("[data-sv-composer] textarea") !== null,
  ).toBe(false);
});

test("ConversationComposerDock mounts NonOwnerMessageInput and external thread state when not owner", async () => {
  const ui = await mountWeb(
    <ConversationView
      conversation={makeConversation({ user_id: ownerId })}
      backHref="/"
      isOwner={false}
      initialDensity="full"
      autoFocusInput={false}
    />,
    {
      authenticated: true,
      dispatch: true,
      setup: (backend, store) => {
        setupBackend(backend, store, otherId);
        backend.set(api.sessionAdopt.getAdoptState, adoptState(true));
      },
    },
  );

  const threadState = ui.container.querySelector("[data-cc-thread-state]");
  expect(threadState).not.toBeNull();
  expect(threadState!.textContent).toContain("Waiting on user confirmation");
  expect(threadState!.closest("[data-sv-composer]") === null).toBe(true);
  expect(ui.container.querySelector("[data-sv-composer]") === null).toBe(true);
  const nonHeaderBranchToggles = Array.from(
    ui.container.querySelectorAll("[data-branch-map-toggle]"),
  ).filter((el) => !el.closest("header"));
  expect(nonHeaderBranchToggles.length).toBe(0);
  expect(ui.container.querySelector("[data-chat-input]")).not.toBeNull();
  expect(ui.container.querySelector("textarea")).not.toBeNull();
});

test("ConversationComposerDock replaces composer with permissions dock while runner has pending permissions", async () => {
  const ui = await mountWeb(
    <ConversationView
      conversation={makeConversation()}
      backHref="/"
      initialDensity="full"
      autoFocusInput={false}
    />,
    {
      authenticated: true,
      dispatch: true,
      setup: (backend, store) => {
        setupBackend(backend, store);
        store.syncTable("pendingPermissions", [
          {
            _id: "perm-1" as Id<"pending_permissions">,
            conversation_id: conversationId,
            request_id: "req-1",
            tool_name: "Bash",
            kind: "permission",
            tool_input: JSON.stringify({ command: "ls" }),
            status: "pending" as const,
            created_at: Date.now(),
          },
        ]);
      },
    },
  );

  const permDock = ui.container.querySelector("[data-cc-permission-dock]");
  expect(permDock).not.toBeNull();
  expect(permDock!.textContent).toContain("Bash");
  expect(ui.container.querySelector("textarea") === null).toBe(true);
});

test("ConversationComposerDock renders workflow gate banner and RunLogEndedBar", async () => {
  const runId = "r".repeat(32) as Id<"workflow_runs">;
  const ui = await mountWeb(
    <ConversationView
      conversation={makeConversation({
        workflow_run_id: runId,
        is_workflow_primary: true,
        session_id: `wf-${runId}`,
      })}
      backHref="/"
      initialDensity="full"
      autoFocusInput={false}
    />,
    {
      authenticated: true,
      dispatch: true,
      setup: (backend, store) => {
        setupBackend(backend, store);
        backend.set(api.sessionAdopt.getAdoptState, adoptState(true));
        store.syncTable("workflowRuns", [
          {
            _id: runId,
            status: "paused",
            gate_prompt: "Approve deployment?",
            gate_choices: [{ key: "y", label: "[y] Ship", target: "ship" }],
          },
        ]);
      },
    },
  );

  expect(ui.container.textContent).toContain("Gate");
  expect(ui.container.textContent).toContain("Approve deployment?");
  expect(ui.container.querySelector("textarea")).not.toBeNull();

  await act(async () => {
    ui.backend.set(api.workflow_runs.get, makeWorkflowRun(runId));
  });

  expect(ui.container.querySelector("textarea") === null).toBe(true);
  expect(ui.container.textContent).not.toContain("Approve deployment?");
  const endedBar = ui.container.querySelector("[data-run-log-ended]");
  expect(endedBar).not.toBeNull();
  expect(endedBar!.textContent).toContain("This run has ended.");
});

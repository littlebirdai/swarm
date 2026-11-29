import { expect, test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { act } from "react";
import { mountWeb } from "../../../test-helpers/mountWeb";
import { pending } from "../../../test-helpers/testConvex";
import { ShareControl } from "../../ShareControl";
import { ConversationView } from "../../conversation-view";
import type { ConversationData, Message } from "../types";

const conversationId = "h".repeat(32) as Id<"conversations">;
const parentId = "p".repeat(32) as Id<"conversations">;
const userId = "u".repeat(32) as Id<"users">;

function makeConversation(
  overrides: Partial<ConversationData> = {},
): ConversationData {
  return {
    _id: conversationId,
    user_id: userId,
    short_id: "cx-head1",
    title: "Header extraction check",
    agent_type: "claude",
    model: "claude-sonnet-4-6",
    git_branch: "refactor/header",
    git_remote_url: "https://github.com/littlebirdai/swarm.git",
    parent_conversation_id: parentId,
    fork_children: [
      {
        _id: "f".repeat(32),
        title: "Forked branch",
      },
    ],
    messages: [
      {
        _id: "msg-1",
        timestamp: 10_000,
        role: "user",
        content: "First user prompt for tooltip",
      } as Message,
      {
        _id: "msg-2",
        timestamp: 11_000,
        role: "assistant",
        content: "Checking header",
      } as Message,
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
) {
  store.syncTable("currentUser", { _id: userId });
  for (const query of [
    api.transcripts.webCallsForConversation,
    api.devices.listDevices,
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
    api.permissions.getPendingPermissions,
    api.commits.getCommitsForConversation,
    api.pull_requests.getPRsForConversation,
    api.pull_requests.sessionCardPRs,
    api.users.getMySkills,
    api.accountSwitch.listAccountProfiles,
  ]) {
    backend.set(query, pending);
  }
  backend.mutation(api.users.requestTerminalEndpoints, {
    commands: [],
  });
}

test("ConversationHeader renders title, branch link, device badge, ShareControl, parent link, branch map, and overflow menu", async () => {
  const ui = await mountWeb(
    <ConversationView
      conversation={makeConversation()}
      backHref="/"
      initialDensity="full"
      showMessageInput={false}
      autoFocusInput={false}
      headerExtra={
        <ShareControl
          label="session"
          path={`/conversation/${conversationId}`}
        />
      }
      headerEnd={<span data-test-end>End slot</span>}
    />,
    {
      authenticated: true,
      dispatch: true,
      setup: setupBackend,
    },
  );

  const header = ui.container.querySelector("header[data-sv-convhead]");
  expect(header).not.toBeNull();
  expect(header!.querySelector("[data-cc-conv-title]")?.textContent).toBe(
    "Header extraction check",
  );
  expect(header!.querySelector("[data-cc-facts]")).not.toBeNull();
  expect(header!.textContent).toContain("refactor/header");
  expect(header!.querySelector("[data-cc-runner]")).not.toBeNull();
  expect(
    header!.querySelector('button[aria-label="Share session"]'),
  ).not.toBeNull();
  expect(header!.querySelector("[data-test-end]")?.textContent).toBe(
    "End slot",
  );

  const parentLink = header!.querySelector(
    `a[href="/conversation/${parentId}"]`,
  );
  expect(parentLink).not.toBeNull();

  const branchMapBtn = header!.querySelector<HTMLButtonElement>(
    "[data-branch-map-toggle]",
  );
  expect(branchMapBtn).not.toBeNull();
  expect(branchMapBtn!.textContent).toContain("2");

  expect(
    header!.querySelector('button[aria-label="Session menu"]'),
  ).not.toBeNull();
});

test("ConversationHeader supports inline rename and local search", async () => {
  const ui = await mountWeb(
    <ConversationView
      conversation={makeConversation()}
      backHref="/"
      initialDensity="full"
      showMessageInput={false}
      autoFocusInput={false}
    />,
    {
      authenticated: true,
      dispatch: true,
      setup: setupBackend,
    },
  );

  const titleEl = ui.container.querySelector("[data-cc-conv-title]");
  expect(titleEl).not.toBeNull();

  await act(async () => {
    titleEl!.dispatchEvent(
      new window.MouseEvent("dblclick", { bubbles: true }),
    );
  });

  const renameInput = ui.container.querySelector<HTMLInputElement>(
    'header[data-sv-convhead] input[class*="border-b"]',
  );
  expect(renameInput).not.toBeNull();
  expect(renameInput!.value).toBe("Header extraction check");

  await act(async () => {
    renameInput!.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  expect(ui.container.querySelector("[data-cc-conv-title]")?.textContent).toBe(
    "Header extraction check",
  );

  const menuTrigger = ui.container.querySelector<HTMLButtonElement>(
    'button[aria-label="Session menu"]',
  );
  await act(async () => {
    menuTrigger!.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
  });
  const searchItem = [
    ...document.body.querySelectorAll('[role="menuitem"]'),
  ].find((el) => el.textContent?.includes("Search in conversation"));
  expect(searchItem).toBeDefined();

  await act(async () => {
    (searchItem as HTMLElement).click();
  });

  const searchInput = ui.container.querySelector<HTMLInputElement>(
    "input[data-cc-conv-search-input]",
  );
  expect(searchInput).not.toBeNull();

  await act(async () => {
    searchInput!.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  expect(
    ui.container.querySelector("input[data-cc-conv-search-input]"),
  ).toBeNull();
});

test("ConversationHeader hides workspace chips for guest viewers", async () => {
  const ui = await mountWeb(
    <ConversationView
      conversation={makeConversation()}
      backHref="/"
      guest
      isOwner={false}
      initialDensity="condensed"
      showMessageInput={false}
      autoFocusInput={false}
      headerEnd={<a href="/login">Sign in</a>}
    />,
    {
      authenticated: true,
      dispatch: true,
      setup: setupBackend,
    },
  );

  const header = ui.container.querySelector("header[data-sv-convhead]");
  expect(header).not.toBeNull();
  expect(header!.querySelector("[data-cc-conv-title]")?.textContent).toBe(
    "Header extraction check",
  );
  expect(
    header!.querySelector(`a[href="/conversation/${parentId}"]`),
  ).toBeNull();
  expect(header!.querySelector("[data-branch-map-toggle]")).toBeNull();
  expect(header!.textContent).not.toContain("refactor/header");
  expect(header!.textContent).toContain("Sign in");
});

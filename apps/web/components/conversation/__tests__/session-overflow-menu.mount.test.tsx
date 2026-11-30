import { expect, test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { act } from "react";
import { styleValue } from "../../../test-helpers/modernDom";
import { mountWeb } from "../../../test-helpers/mountWeb";
import { pending } from "../../../test-helpers/testConvex";
import { ThemeContext } from "../../ThemeProvider";
import { ConversationView } from "../../conversation-view";
import type { ConversationData, Message } from "../types";

const conversationId = "m".repeat(32) as Id<"conversations">;
const subagentId = "n".repeat(32) as Id<"conversations">;
const userId = "u".repeat(32) as Id<"users">;

const SAMPLE_DIFF = [
  "diff --git a/src/example.ts b/src/example.ts",
  "index 1111111..2222222 100644",
  "--- a/src/example.ts",
  "+++ b/src/example.ts",
  "@@ -1 +1 @@",
  "-const fixed = false;",
  "+const fixed = true;",
].join("\n");

function makeConversation(subagentTitle: string): ConversationData {
  return {
    _id: conversationId,
    user_id: userId,
    short_id: "cx-menu1",
    title: "Overflow menu check",
    git_branch: "main",
    compaction_count: 2,
    child_conversations: [
      {
        _id: subagentId,
        title: subagentTitle,
        is_subagent: true,
      },
    ],
    messages: [
      {
        _id: "msg-1",
        timestamp: 10_000,
        role: "user",
        content: "Check menu",
      } as Message,
      {
        _id: "msg-2",
        timestamp: 11_000,
        role: "assistant",
        content: "Done",
        thinking: "internal thoughts",
      } as Message,
    ],
  };
}

function setupConversationBackend(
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
    api.conversationReadAnchors.get,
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
  backend.set(api.conversationReads.getConversationGitDiff, {
    git_diff: SAMPLE_DIFF,
    git_diff_staged: null,
    git_status: null,
  });
  backend.mutation(api.users.requestTerminalEndpoints, {
    commands: [],
  });
  backend.mutation(api.dispatch.dispatch, null);
}

async function openOverflowMenu(container: HTMLElement) {
  const trigger = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Session menu"]',
  );
  expect(trigger).not.toBeNull();
  await act(async () => {
    trigger!.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "ArrowDown",
        bubbles: true,
      }),
    );
  });
  return trigger!;
}

function findMenuItem(label: string): HTMLElement {
  const item = [...document.body.querySelectorAll('[role="menuitem"]')].find(
    (el) => el.textContent?.includes(label),
  );
  expect(item).toBeDefined();
  return item as HTMLElement;
}

test("SessionOverflowMenu preserves multi-line subagent titles, updates on rename, and toggles thinking and diff", async () => {
  const ui = await mountWeb(
    <ConversationView
      conversation={makeConversation("Line one\nLine two")}
      backHref="/"
      initialDensity="full"
      showMessageInput={false}
      autoFocusInput={false}
    />,
    {
      authenticated: true,
      dispatch: true,
      setup: setupConversationBackend,
    },
  );

  await openOverflowMenu(ui.container);

  const menuText = document.body.textContent ?? "";
  expect(menuText).toContain("Copy link");
  expect(menuText).toContain("cx-menu1");
  expect(menuText).toContain("Search in conversation");
  expect(menuText).toContain("Show thinking");
  expect(menuText).toContain("Show git diff");
  expect(menuText).toContain("2 compactions");
  expect(menuText).toContain("Subagents (1)");
  expect(menuText).not.toContain("Subagents (2)");
  const subagentLinks = document.body.querySelectorAll(
    `a[href="/conversation/${subagentId}"]`,
  );
  expect(subagentLinks).toHaveLength(1);
  expect(subagentLinks[0]?.textContent).toContain("Line one\nLine two");

  await act(async () => {
    findMenuItem("Show thinking").click();
  });
  expect(ui.container.textContent).toContain("internal thoughts");

  await openOverflowMenu(ui.container);
  expect(document.body.textContent).toContain("Hide thinking");

  await act(async () => {
    findMenuItem("Show git diff").click();
  });
  expect(ui.container.textContent).toContain("src/example.ts");

  await ui.rerender(
    <ConversationView
      conversation={makeConversation("Updated subagent")}
      backHref="/"
      initialDensity="full"
      showMessageInput={false}
      autoFocusInput={false}
    />,
  );

  await openOverflowMenu(ui.container);
  const updatedText = document.body.textContent ?? "";
  expect(updatedText).toContain("Subagents (1)");
  expect(updatedText).toContain("Updated subagent");
  expect(updatedText).not.toContain("Line one\nLine two");
});

test("SessionOverflowMenu opens from the modern style trigger", async () => {
  const ui = await mountWeb(
    <ThemeContext.Provider value={styleValue("modern")}>
      <ConversationView
        conversation={makeConversation("Modern child")}
        backHref="/"
        showMessageInput={false}
        autoFocusInput={false}
      />
    </ThemeContext.Provider>,
    {
      authenticated: true,
      dispatch: true,
      setup: setupConversationBackend,
    },
  );

  const trigger = await openOverflowMenu(ui.container);
  expect(trigger.className).toContain("modern:w-7");
  expect(document.body.textContent).toContain("Copy link");
  expect(document.body.textContent).toContain("Modern child");
});

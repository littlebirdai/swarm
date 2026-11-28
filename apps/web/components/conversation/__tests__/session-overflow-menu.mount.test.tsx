import { expect, test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { act } from "react";
import { mountWeb } from "../../../test-helpers/mountWeb";
import { pending } from "../../../test-helpers/testConvex";
import { ConversationView } from "../../conversation-view";
import type { Message } from "../types";

const conversationId = "m".repeat(32) as Id<"conversations">;
const subagentId = "n".repeat(32) as Id<"conversations">;
const userId = "u".repeat(32) as Id<"users">;

test("ConversationView renders SessionOverflowMenu and opens its actions", async () => {
  const ui = await mountWeb(
    <ConversationView
      conversation={{
        _id: conversationId,
        user_id: userId,
        short_id: "cx-menu1",
        title: "Overflow menu check",
        git_branch: "main",
        compaction_count: 2,
        child_conversations: [
          {
            _id: subagentId,
            title: "Research subagent",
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
      }}
      backHref="/"
      showMessageInput={false}
      autoFocusInput={false}
    />,
    {
      authenticated: true,
      dispatch: true,
      setup(backend, store) {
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
        backend.set(api.conversationReads.getConversationGitDiff, {
          git_diff: null,
          git_diff_staged: null,
        });
        backend.mutation(api.users.requestTerminalEndpoints, {
          commands: [],
        });
      },
    },
  );

  const trigger = ui.container.querySelector<HTMLButtonElement>(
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

  const menuText = document.body.textContent ?? "";
  expect(menuText).toContain("Copy link");
  expect(menuText).toContain("cx-menu1");
  expect(menuText).toContain("Search in conversation");
  expect(menuText).toContain("Show thinking");
  expect(menuText).toContain("Show git diff");
  expect(menuText).toContain("2 compactions");
  expect(menuText).toContain("Subagents (1)");
  expect(menuText).toContain("Research subagent");
});

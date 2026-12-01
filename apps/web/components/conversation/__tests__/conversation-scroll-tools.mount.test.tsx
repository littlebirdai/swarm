import { expect, test } from "bun:test";
import { createRef } from "react";
import { getFunctionName } from "convex/server";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { act } from "react";
import type { SenderContext } from "../../../lib/messageSender";
import { mountWeb } from "../../../test-helpers/mountWeb";
import { pending } from "../../../test-helpers/testConvex";
import { ConversationView } from "../../conversation-view";
import { ConversationScrollTools } from "../conversation-scroll-tools";
import { ConversationShareBar } from "../conversation-share-bar";
import { ConversationStickyPrompt } from "../conversation-sticky-prompt";
import type { ConversationData, Message, UserMessageKind } from "../types";

const conversationId = "e".repeat(32) as Id<"conversations">;
const ownerId = "u".repeat(32) as Id<"users">;

const sampleMessages: Message[] = [
  {
    _id: "msg-1",
    timestamp: 10_000,
    role: "user",
    content: "First question about retries",
  },
  {
    _id: "msg-2",
    timestamp: 11_000,
    role: "assistant",
    content: "Retries happen on transient errors.",
  },
];

function makeConversation(
  overrides: Partial<ConversationData> = {},
): ConversationData {
  return {
    _id: conversationId,
    user_id: ownerId,
    short_id: "cx-scr1",
    title: "Scroll tools test",
    agent_type: "claude",
    status: "active",
    message_count: 2,
    messages: sampleMessages,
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
  store.syncTable("currentUser", { _id: ownerId });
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

test("ConversationView mounts scroll tools and triggers jump callbacks", async () => {
  let startCalls = 0;
  let endCalls = 0;
  const ui = await mountWeb(
    <ConversationView
      conversation={makeConversation()}
      backHref="/"
      hasMoreAbove={true}
      hasMoreBelow={true}
      onJumpToStart={() => {
        startCalls += 1;
      }}
      onJumpToEnd={() => {
        endCalls += 1;
      }}
      initialDensity="full"
      autoFocusInput={false}
    />,
    {
      authenticated: true,
      dispatch: true,
      setup: (backend, store) => setupBackend(backend, store),
    },
  );

  const tools = ui.container.querySelector("[data-cc-scroll-tools]");
  expect(tools).not.toBeNull();
  expect(
    ui.container.querySelector("[data-cc-scroll-progress]"),
  ).not.toBeNull();

  const topBtn = tools!.querySelector<HTMLButtonElement>(
    'button[aria-label="Scroll to top"]',
  );
  expect(topBtn).not.toBeNull();
  await act(async () => {
    topBtn!.click();
  });
  expect(startCalls).toBe(1);

  const bottomBtn = tools!.querySelector<HTMLButtonElement>(
    'button[aria-label="Scroll to bottom"]',
  );
  expect(bottomBtn).not.toBeNull();
  await act(async () => {
    bottomBtn!.click();
  });
  expect(endCalls).toBe(1);
  await ui.close();
});

test("ConversationScrollTools renders nothing when timeline is empty and supports pending jump cancel buttons", async () => {
  const scrollRef = createRef<HTMLDivElement>();
  const progressRef = createRef<HTMLDivElement>();
  const emptyUi = await mountWeb(
    <ConversationScrollTools
      timelineLength={0}
      conversationId={conversationId}
      presenceEnabled={true}
      containerRef={scrollRef}
      timelineMessageIds={[]}
      scrollProgressRef={progressRef}
      headerHeight={48}
      messageInputHeight={96}
      commentRailW={0}
      jumpPending={null}
      isNearTop={true}
      isNearBottom={true}
      isScrollable={false}
      userScrolled={false}
      guestStayAtTop={false}
      onJumpToTop={() => {}}
      onJumpToBottom={() => {}}
      onJumpToMessage={() => {}}
    />,
    { authenticated: true },
  );
  expect(emptyUi.container.querySelector("[data-cc-scroll-tools]")).toBeNull();
  await emptyUi.close();

  let topClicks = 0;
  let bottomClicks = 0;
  const activeUi = await mountWeb(
    <ConversationScrollTools
      timelineLength={2}
      conversationId={conversationId}
      presenceEnabled={true}
      containerRef={scrollRef}
      timelineMessageIds={["msg-1", "msg-2"]}
      scrollProgressRef={progressRef}
      headerHeight={48}
      messageInputHeight={96}
      commentRailW={0}
      hasMoreAbove={true}
      hasMoreBelow={true}
      jumpPending="start"
      isNearTop={true}
      isNearBottom={true}
      isScrollable={true}
      userScrolled={false}
      guestStayAtTop={false}
      onJumpToTop={() => {
        topClicks += 1;
      }}
      onJumpToBottom={() => {
        bottomClicks += 1;
      }}
      onJumpToMessage={() => {}}
    />,
    {
      authenticated: true,
      setup: (backend) => {
        backend.set(api.docSync.getPresence, []);
        backend.mutation(api.docSync.updatePresence, null);
        backend.mutation(api.docSync.removePresence, null);
      },
    },
  );
  expect(
    activeUi.container.querySelector("[data-cc-scroll-tools]"),
  ).not.toBeNull();
  expect(
    activeUi.container.querySelector("[data-cc-scroll-progress]"),
  ).not.toBeNull();

  const cancelTopBtn = activeUi.container.querySelector<HTMLButtonElement>(
    'button[aria-label="Cancel jump to top"]',
  );
  expect(cancelTopBtn).not.toBeNull();
  await act(async () => {
    cancelTopBtn!.click();
  });
  expect(topClicks).toBe(1);

  await activeUi.rerender(
    <ConversationScrollTools
      timelineLength={2}
      conversationId={conversationId}
      presenceEnabled={true}
      containerRef={scrollRef}
      timelineMessageIds={["msg-1", "msg-2"]}
      scrollProgressRef={progressRef}
      headerHeight={48}
      messageInputHeight={96}
      commentRailW={0}
      hasMoreAbove={true}
      hasMoreBelow={true}
      jumpPending="end"
      isNearTop={true}
      isNearBottom={true}
      isScrollable={true}
      userScrolled={false}
      guestStayAtTop={false}
      onJumpToTop={() => {
        topClicks += 1;
      }}
      onJumpToBottom={() => {
        bottomClicks += 1;
      }}
      onJumpToMessage={() => {}}
    />,
  );
  const cancelBottomBtn = activeUi.container.querySelector<HTMLButtonElement>(
    'button[aria-label="Cancel jump to bottom"]',
  );
  expect(cancelBottomBtn).not.toBeNull();
  await act(async () => {
    cancelBottomBtn!.click();
  });
  expect(bottomClicks).toBe(1);
});

test("ConversationShareBar toggles full conversation switch, creates share link, and cancels", async () => {
  let closeCount = 0;
  const copiedUrls: string[] = [];
  const ui = await mountWeb(
    <ConversationShareBar
      open={true}
      selectedMessageIds={new Set(["msg-2", "msg-1"])}
      messages={sampleMessages}
      conversationTitle="Scroll tools test"
      chatOn={true}
      onClose={() => {
        closeCount += 1;
      }}
    />,
    {
      authenticated: true,
      setup: (backend) => {
        backend.mutation(api.messages.generateMessageShareLink, "tok-abc");
      },
    },
  );
  const prevClipboard = Object.getOwnPropertyDescriptor(
    globalThis.navigator,
    "clipboard",
  );
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        copiedUrls.push(text);
      },
    },
  });
  try {
    const bar = ui.container.querySelector("[data-cc-share-bar]");
    expect(bar).not.toBeNull();
    expect(bar!.textContent).toContain("2 messages selected");

    const checkbox = bar!.querySelector<HTMLInputElement>(
      'input[type="checkbox"]',
    );
    expect(checkbox).not.toBeNull();
    expect(checkbox!.checked).toBe(false);

    await act(async () => {
      checkbox!.click();
    });

    const confirmDialogBtn = document.body.querySelector<HTMLButtonElement>(
      "[data-switch-confirm]",
    );
    expect(confirmDialogBtn).not.toBeNull();
    await act(async () => {
      confirmDialogBtn!.click();
    });

    expect(checkbox!.checked).toBe(true);
    expect(bar!.textContent).toContain("(becomes public)");

    const copyBtn = Array.from(bar!.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Copy share link"),
    );
    expect(copyBtn).toBeDefined();
    await act(async () => {
      copyBtn!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const shareMutations = ui.backend.mutations.filter(
      (m) => m.name === getFunctionName(api.messages.generateMessageShareLink),
    );
    expect(shareMutations.length).toBe(1);
    expect(shareMutations[0]!.args).toEqual({
      message_id: "msg-1",
      context_before: 0,
      context_after: 0,
      message_ids: ["msg-1", "msg-2"],
      include_conversation_link: true,
    });
    expect(copiedUrls.length).toBe(1);
    expect(copiedUrls[0]).toContain("/share/message/tok-abc");
    expect(closeCount).toBe(1);

    const cancelBtn = Array.from(bar!.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Cancel",
    );
    expect(cancelBtn).toBeDefined();
    await act(async () => {
      cancelBtn!.click();
    });
    expect(closeCount).toBe(2);
  } finally {
    if (prevClipboard) {
      Object.defineProperty(globalThis.navigator, "clipboard", prevClipboard);
    } else {
      Reflect.deleteProperty(globalThis.navigator, "clipboard");
    }
  }
});

test("ConversationStickyPrompt renders sender badge, selects on click, and dismisses without bubbling", async () => {
  const stickyElRef = createRef<HTMLDivElement>();
  let selectedCount = 0;
  const dismissedIds: string[] = [];
  const kindMap = new Map<string, UserMessageKind>([
    ["msg-1", { kind: "normal" }],
    [
      "msg-wf",
      {
        kind: "workflow_frame",
        frame: "user request",
        body: "Run checks cleanly",
      },
    ],
  ]);
  const senderContext: SenderContext = {
    ownerId,
    ownerName: "Ashot",
    ownerImage: null,
    viewerId: ownerId,
    lookup: () => undefined,
  };

  const ui = await mountWeb(
    <ConversationStickyPrompt
      stickyElRef={stickyElRef}
      activeStickyMsg={{
        index: 0,
        id: "msg-1",
        content: "First question about retries",
      }}
      headerHeight={52}
      messages={sampleMessages}
      serverUserMessages={undefined}
      userMsgKindMap={kindMap}
      senderContext={senderContext}
      onSelect={() => {
        selectedCount += 1;
      }}
      onDismiss={(id) => {
        dismissedIds.push(id);
      }}
    />,
    { authenticated: true },
  );

  const stickyCard = ui.container.querySelector("[data-sv-sticky]");
  expect(stickyCard).not.toBeNull();
  expect(
    ui.container.querySelector("[data-sv-sticky-who]")!.textContent,
  ).toContain("Ashot");
  expect(
    ui.container.querySelector("[data-sv-sticky-body]")!.textContent,
  ).toContain("First question about retries");

  await act(async () => {
    stickyCard!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  expect(selectedCount).toBe(1);

  const dismissBtn = ui.container.querySelector<HTMLButtonElement>(
    'button[aria-label="Dismiss"]',
  );
  expect(dismissBtn).not.toBeNull();
  await act(async () => {
    dismissBtn!.click();
  });
  expect(dismissedIds).toEqual(["msg-1"]);
  expect(selectedCount).toBe(1);

  await ui.rerender(
    <ConversationStickyPrompt
      stickyElRef={stickyElRef}
      activeStickyMsg={{
        index: 1,
        id: "msg-wf",
        content: "Run checks cleanly",
      }}
      headerHeight={52}
      messages={sampleMessages}
      serverUserMessages={undefined}
      userMsgKindMap={kindMap}
      senderContext={senderContext}
      onSelect={() => {
        selectedCount += 1;
      }}
      onDismiss={(id) => {
        dismissedIds.push(id);
      }}
    />,
  );
  expect(
    ui.container.querySelector("[data-sv-sticky-who]")!.textContent,
  ).toContain("Request");
});

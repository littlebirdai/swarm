import { afterEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import type { LateJoinSummary } from "../../../hooks/use-late-join-summary";
import { replaceGlobals } from "../../../test-helpers/globals";
import { mountWeb } from "../../../test-helpers/mountWeb";
import { pending } from "../../../test-helpers/testConvex";
import { ConversationView } from "../../conversation-view";
import type { Message } from "../types";

const FLAG = "VITE_LATE_JOIN_SUMMARY";
const previousFlag = process.env[FLAG];

afterEach(() => {
  if (previousFlag === undefined) delete process.env[FLAG];
  else process.env[FLAG] = previousFlag;
});

const conversationId = "j".repeat(32) as Id<"conversations">;
const userId = "u".repeat(32) as Id<"users">;
const anchorMsgId = "m".repeat(32) as Id<"messages">;
const latestMsgId = "n".repeat(32) as Id<"messages">;
const questionMsgId = "q".repeat(32) as Id<"messages">;
const decisionId = "d".repeat(32) as Id<"session_decisions">;

const inlineSummary: LateJoinSummary = {
  anchor: {
    message_id: anchorMsgId,
    offset: 0.2,
    timestamp: 1_000,
    changed_at: 1_500,
  },
  new_turns: 3,
  turns_truncated: false,
  changed_files: [
    { path: "apps/web/components/conversation-view.tsx", count: 2 },
  ],
  changed_files_total: 1,
  changed_files_truncated: false,
  decisions: [
    {
      _id: decisionId,
      short_id: "sd-42",
      title: "Keep summary behind flag?",
      state: "pending",
    },
  ],
  decisions_total: 1,
  decisions_truncated: false,
  can_open_decisions: true,
  open_prompt: {
    kind: "question",
    source: "message",
    label: "Which target should ship first?",
    created_at: 8_000,
    message_id: questionMsgId,
    timestamp: 8_000,
  },
};

async function mountConversation({
  clock = false,
  onSetup,
}: {
  clock?: boolean;
  onSetup?: () => void;
} = {}) {
  process.env[FLAG] = "1";
  const jump = mock((_timestamp: number) => {});
  const ui = await mountWeb(
    <ConversationView
      conversation={{
        _id: conversationId,
        user_id: userId,
        title: "Late join jump race",
        messages: [
          {
            _id: latestMsgId,
            timestamp: 10_000,
            role: "user",
            content: "Latest message",
          } as Message,
        ],
      }}
      backHref="/"
      hideHeader
      showMessageInput={false}
      autoFocusInput={false}
      onJumpToTimestamp={jump}
    />,
    {
      authenticated: true,
      clock,
      dispatch: true,
      setup(backend, store) {
        onSetup?.();
        store.syncTable("currentUser", { _id: userId });
        for (const query of [
          api.transcripts.webCallsForConversation,
          api.devices.listDevices,
          api.edgeRunLease.forcedMoveOptions,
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
        ])
          backend.set(query, pending);
        backend.mutation(api.users.requestTerminalEndpoints, {
          commands: [],
        });
        backend.mutation(api.dispatch.dispatch, null);
        backend.set(api.lateJoinSummary.get, inlineSummary);
      },
    },
  );
  return { ...ui, jump };
}

test("keeps prompt panel clickable when mount scroll rAF or landing timer fires between clicks and cancels both on unmount", async () => {
  let nextFrameId = 1;
  const pendingFrames = new Map<number, FrameRequestCallback>();
  const cancelledFrameNames: string[] = [];
  const frames: { restore?: () => void } = {};
  const installControlledFrames = () => {
    pendingFrames.clear();
    cancelledFrameNames.length = 0;
    frames.restore = replaceGlobals({
      requestAnimationFrame: (callback: FrameRequestCallback) => {
        const id = nextFrameId++;
        pendingFrames.set(id, callback);
        return id;
      },
      cancelAnimationFrame: (id: number) => {
        const callback = pendingFrames.get(id);
        if (callback) cancelledFrameNames.push(callback.name);
        pendingFrames.delete(id);
      },
    });
  };

  const ui = await mountConversation({
    clock: true,
    onSetup: installControlledFrames,
  });
  try {
    const inlineChipBtn = ui.container.querySelector<HTMLButtonElement>(
      "[data-cc-late-join-prompt-badge]",
    );
    const inlinePromptBtn = ui.container.querySelector<HTMLButtonElement>(
      "[data-cc-late-join-prompt-jump]",
    );
    expect(inlineChipBtn !== null).toBe(true);
    expect(inlinePromptBtn !== null).toBe(true);
    expect(pendingFrames.size).toBeGreaterThan(0);

    await act(async () => {
      inlineChipBtn!.click();
    });
    expect(ui.jump.mock.calls).toEqual([[8_000]]);

    await act(async () => {
      for (const [id, callback] of Array.from(pendingFrames.entries())) {
        pendingFrames.delete(id);
        callback(16);
      }
    });
    await ui.clock!.advance(1_000);

    expect(
      ui.container.querySelector("[data-cc-late-join-summary]") !== null,
    ).toBe(true);

    await act(async () => {
      inlinePromptBtn!.click();
    });
    expect(ui.jump.mock.calls).toEqual([[8_000], [8_000]]);
  } finally {
    await ui.close();
    frames.restore?.();
  }

  const cleanupUi = await mountConversation({
    clock: true,
    onSetup: installControlledFrames,
  });
  const feed =
    cleanupUi.container.querySelector<HTMLElement>("[data-sv-feed]")!;
  let scrollCallsOnDetachedFeed = 0;
  feed.addEventListener("scroll", () => {
    if (!feed.isConnected) scrollCallsOnDetachedFeed += 1;
  });
  try {
    expect(pendingFrames.size).toBeGreaterThan(0);
    await cleanupUi.close();
    expect(cancelledFrameNames).toContain("handleScroll");
    expect(
      Array.from(pendingFrames.values()).some(
        (callback) => callback.name === "handleScroll",
      ),
    ).toBe(false);
    expect(scrollCallsOnDetachedFeed).toBe(0);
    expect(
      cleanupUi.pendingTimers.some(
        (timer) => timer.kind === "timeout" && timer.delay === 1_000,
      ),
    ).toBe(false);
  } finally {
    frames.restore?.();
  }
});

test("keeps late-join panel visible when an anchor or prompt jump lands within 100px of the bottom", async () => {
  const ui = await mountConversation();
  try {
    const feed = ui.container.querySelector<HTMLElement>("[data-sv-feed]")!;
    let scrollTop = 600;
    Object.defineProperty(feed, "scrollHeight", {
      configurable: true,
      value: 1_000,
    });
    Object.defineProperty(feed, "clientHeight", {
      configurable: true,
      value: 400,
    });
    Object.defineProperty(feed, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });

    const jumpBtn = ui.container.querySelector<HTMLButtonElement>(
      "[data-cc-late-join-jump]",
    );
    expect(jumpBtn !== null).toBe(true);
    await act(async () => {
      jumpBtn!.click();
      scrollTop = 550;
      feed.dispatchEvent(new Event("scroll"));
    });
    expect(ui.jump.mock.calls).toEqual([[inlineSummary.anchor.timestamp]]);
    expect(
      ui.container.querySelector("[data-cc-late-join-summary]") !== null,
    ).toBe(true);

    const chipBtn = ui.container.querySelector<HTMLButtonElement>(
      "[data-cc-late-join-prompt-badge]",
    );
    expect(chipBtn !== null).toBe(true);
    await act(async () => {
      chipBtn!.click();
      scrollTop = 520;
      feed.dispatchEvent(new Event("scroll"));
    });
    expect(ui.jump.mock.calls).toEqual([
      [inlineSummary.anchor.timestamp],
      [8_000],
    ]);
    expect(
      ui.container.querySelector("[data-cc-late-join-summary]") !== null,
    ).toBe(true);

    await act(async () => {
      scrollTop = 100;
      feed.dispatchEvent(new Event("scroll"));
    });
    expect(
      ui.container.querySelector("[data-cc-late-join-summary]") !== null,
    ).toBe(true);

    await act(async () => {
      scrollTop = 600;
      feed.dispatchEvent(new Event("scroll"));
    });
    expect(
      ui.container.querySelector("[data-cc-late-join-summary]") === null,
    ).toBe(true);
  } finally {
    await ui.close();
  }
});

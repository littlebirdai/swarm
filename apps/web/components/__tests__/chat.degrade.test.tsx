// A TEAM CHAT CHANNEL PAINTS ITS CACHED LINES WHEN ITS BACKEND IS MISSING.
//
// /chat/<channel> mounted in the dashboard shell over a convex transport that
// answers every query "Could not find public function" (test-helpers/
// missingBackend.tsx), the live site between a web push and its convex
// deploy. The channel paints the chat collections; the channel list, the
// Slack people, the roles, who is typing and the message pages only refresh or annotate
// them, so the cached channel and its line stay on screen and no part of the
// page falls into an ErrorBoundary.
// Run: cd apps/web && bun test --isolate components/__tests__/chat.degrade.test.tsx
import { expect, test } from "bun:test";
import {
  describeFailures,
  fixtureId,
  installDom,
  installMissingBackend,
  seedViewer,
  TEAM_ID,
  VIEWER_ID,
} from "../../test-helpers/missingBackend";

const CHANNEL = fixtureId("chatgeneral");

const { mountPage, mountSurface } = installDom(
  `https://app.test/chat/${CHANNEL}`,
);
const answers: Record<string, unknown> = {};
const backend = await installMissingBackend({ answers });
await seedViewer();

const { useInboxStore } = await import("../../store/inboxStore");
const { default: ChatPage } = await import("../../app/chat/page");
const { TeamFeatureOverride } = await import("../../lib/teamFeatures");
const { MemoryRouter, Route, Routes } = await import("react-router");

const now = Date.now();
const store = useInboxStore.getState();
store.syncTable("chatChannels", [
  {
    _id: CHANNEL,
    team_id: TEAM_ID,
    workspace: `team:${TEAM_ID}`,
    name: "release-room",
    is_default: true,
    created_at: now - 86_400_000,
    updated_at: now - 60_000,
  },
] as any);
store.syncTable("chatMessages", [
  {
    _id: fixtureId("chatline"),
    team_id: TEAM_ID,
    channel_id: CHANNEL,
    user_id: VIEWER_ID,
    content: "Cutting the 1.1.168 release after lunch",
    created_at: now - 60_000,
    updated_at: now - 60_000,
  },
] as any);

test("a chat channel paints its cached line with every query missing", async () => {
  const page = await mountPage(`/chat/${CHANNEL}`, {
    "chat/:channelId": <ChatPage />,
  });
  try {
    expect(describeFailures(page)).toBe("");
    const text = page.text();
    expect(text).toContain("release-room");
    const shell = page.container.querySelector(".ch-shell");
    expect(shell?.parentElement?.matches(".h-full.min-h-0")).toBeTruthy();
    expect(text).toContain("Cutting the 1.1.168 release after lunch");
    for (const fn of [
      "chat:listChannels",
      "chat:listMessages",
      "chatTyping:list",
      "slackSync:listSlackPeople",
      "org:roles",
    ]) {
      expect(backend.refused).toContain(fn);
    }
  } finally {
    await page.unmount();
  }
}, 120_000);

test("standalone community chat uses its own page wrapper", async () => {
  const originalPath = window.location.pathname;
  window.history.replaceState(null, "", "/community");
  try {
    const page = await mountPage("/community", {
      community: <ChatPage scope="community" />,
    });
    try {
      expect(describeFailures(page)).toBe("");
      expect(
        page.container.querySelector(".ch-community-page > .ch-shell"),
      ).not.toBeNull();
    } finally {
      await page.unmount();
    }
  } finally {
    window.history.replaceState(null, "", originalPath);
  }
}, 120_000);

test("the chat view releases its channel target when chat is disabled or the feed is unavailable", async () => {
  const page = (chat: boolean) =>
    mountSurface(
      <MemoryRouter initialEntries={[`/chat/${CHANNEL}`]}>
        <TeamFeatureOverride.Provider value={{ chat }}>
          <Routes>
            <Route path="/chat/:channelId" element={<ChatPage />} />
          </Routes>
        </TeamFeatureOverride.Provider>
      </MemoryRouter>,
    );
  const targets = () =>
    Object.values(useInboxStore.getState().scopeViewTargets);
  for (const [chat, unavailable] of [
    [true, false],
    [false, false],
    [true, true],
  ] as const) {
    if (unavailable) answers["chat:listMessages"] = { unavailable: true };
    let pinned = false;
    const unsubscribe = useInboxStore.subscribe(() => {
      if (targets().some((set) => set.some(({ id }) => id === CHANNEL)))
        pinned = true;
    });
    try {
      const mounted = await page(chat);
      try {
        expect(describeFailures(mounted)).toBe("");
        if (unavailable)
          await mounted.waitFor(() =>
            mounted.text().includes("This channel isn't available"),
          );
        expect(pinned, `chat=${chat}, unavailable=${unavailable}`).toBe(
          chat && !unavailable,
        );
      } finally {
        await mounted.unmount();
      }
    } finally {
      unsubscribe();
      delete answers["chat:listMessages"];
    }
  }
}, 120_000);

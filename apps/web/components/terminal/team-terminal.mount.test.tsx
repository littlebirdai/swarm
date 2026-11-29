import { expect, test } from "bun:test";
import { act } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { mountWeb } from "../../test-helpers/mountWeb";
import { button } from "../../test-helpers/composer-control-fixture";
import { ConversationTerminalSplit } from "./session-terminal";

const conversationId = "team-watch-conversation" as Id<"conversations">;
const share = "team-watch-grant" as Id<"terminal_watch_shares">;
const viewer = "team-watcher" as Id<"users">;
const participant = "team-watcher-row" as Id<"session_participants">;
const conversationArgs = { conversation_id: conversationId };
const leaseArgs = { ...conversationArgs, share };
const apiWatch = api.terminalWatch;

test("the owner sees who watches and stops a viewer with one press", async () => {
  const { container, backend } = await mountWeb(
    <ConversationTerminalSplit convKey={conversationId} teamTerminal />,
    {
      dispatch: true,
      setup: (backend) => {
        backend.set(apiWatch.status, { role: "owner" });
        backend.set(apiWatch.watchers, [
          {
            user_id: viewer,
            participant_id: participant,
            name: "Ana",
            expires_at: 1,
            remaining_ms: 50_000,
          },
        ]);
        backend.mutation(api.dispatch.dispatch, { status: "lowered" });
      },
    },
  );
  expect(backend.queryRequests).toEqual([]);
  await act(async () => button(container, "Team terminal").click());
  expect(container.textContent).not.toContain("Share terminal");
  expect(
    container.querySelector('[aria-label="Terminal viewers"]')?.textContent,
  ).toContain("Ana");
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('[aria-label="Stop Ana watching"]')!
      .click(),
  );
  expect(backend.mutations.at(-1)?.args).toMatchObject({
    action: "changeParticipant",
    args: [
      {
        kind: "lower",
        conversationId,
        participantId: participant,
        userId: viewer,
        rung: "drive",
      },
    ],
  });
});

test("a Type holder opens the terminal, then watches the binding it made", async () => {
  const { container, backend } = await mountWeb(
    <ConversationTerminalSplit convKey={conversationId} teamTerminal />,
    {
      setup: (backend) => {
        backend.set(apiWatch.status, { role: "viewer", share: null });
        backend.set(apiWatch.screen, {
          connecting: true,
          text: null,
          revision: null,
          stale_in_ms: 0,
          expires_in_ms: 50_000,
        });
        backend.mutation(apiWatch.open, share);
        backend.mutation(apiWatch.watch, true);
        backend.mutation(apiWatch.leave, true);
      },
    },
  );
  await act(async () => button(container, "Team terminal").click());
  await act(async () => button(container, "Watch terminal").click());
  expect(backend.mutations.map((call) => call.args)).toEqual([
    conversationArgs,
    { ...leaseArgs, renew: false },
  ]);
  expect(container.textContent).toContain("Connecting…");
});

test("a teammate opens a screen-only pane and revocation clears it", async () => {
  const { container, dom, backend } = await mountWeb(
    <ConversationTerminalSplit convKey={conversationId} teamTerminal />,
    {
      setup: (backend) => {
        backend.set(apiWatch.status, { role: "viewer", share });
        backend.set(apiWatch.screen, {
          connecting: false,
          text: "redacted screen",
          revision: 1,
          stale_in_ms: 12_000,
          expires_in_ms: 50_000,
        });
        backend.mutation(apiWatch.watch, true);
        backend.mutation(apiWatch.leave, true);
      },
    },
  );
  expect(container.textContent).not.toContain("redacted screen");
  await act(async () => button(container, "Team terminal").click());
  await act(async () => button(container, "Watch terminal").click());
  const screen = container.querySelector(
    'pre[aria-label="Read-only terminal screen"]',
  );
  expect(screen?.textContent).toBe("redacted screen");
  expect(
    container.querySelector("input,textarea,[contenteditable],canvas"),
  ).toBeNull();
  await act(async () =>
    screen?.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "a", bubbles: true }),
    ),
  );
  expect(backend.mutations.map((call) => call.args)).toEqual([
    { ...leaseArgs, renew: false },
  ]);
  await act(async () =>
    backend.set(apiWatch.screen, {
      connecting: false,
      text: null,
      revision: 2,
      stale_in_ms: 12_000,
      expires_in_ms: 50_000,
    }),
  );
  expect(container.textContent).toContain("Terminal paused");
  await act(async () => backend.set(apiWatch.screen, null));
  expect(container.textContent).not.toContain("redacted screen");
  expect(container.textContent).toContain("Watch terminal");
  expect(backend.mutations.map((call) => call.args)).toEqual([
    { ...leaseArgs, renew: false },
    leaseArgs,
  ]);
  await act(async () => backend.set(apiWatch.status, null));
  expect(container.textContent).toContain("Terminal unavailable");
  await act(async () => button(container, "Hide team terminal").click());
  expect(container.textContent).toBe("Team terminal");
});

test("a failed terminal status query leaves the session surface in place", async () => {
  const { container } = await mountWeb(
    <>
      <span>Session transcript</span>
      <ConversationTerminalSplit convKey={conversationId} teamTerminal />
    </>,
    {
      setup: (backend) =>
        backend.set(apiWatch.status, new Error("Unavailable")),
    },
  );
  await act(async () => button(container, "Team terminal").click());
  expect(container.textContent).toContain("Session transcript");
  expect(container.textContent).toContain("Terminal unavailable");
});

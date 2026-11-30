import { expect, test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { act } from "react";
import { NotificationBell } from "../NotificationBell";
import { useInboxStore } from "../../store/inboxStore";
import { mountWeb } from "../../test-helpers/mountWeb";

const CONVERSATION = "j57bellgrantconversation00000000";
const PARTICIPANT = "participant-bell" as Id<"session_participants">;

test("confirming Grant from the bell writes the grant instead of closing the bell", async () => {
  const calls: { action: string; args: unknown[] }[] = [];
  const ui = await mountWeb(<NotificationBell />, {
    authenticated: true,
    dispatch: true,
    setup(backend) {
      backend.set(api.notifications.list, [
        {
          _id: "notification-bell",
          type: "needs_you",
          message: "Robin asks to drive in this session",
          read: false,
          created_at: 1,
          conversation_id: CONVERSATION,
          participant_id: PARTICIPANT,
          participant_requested_at: 500,
          actor: null,
          conversation: null,
        },
      ] as never);
      backend.set(api.participants.requests, [
        {
          participant_id: PARTICIPANT,
          user_id: "requester" as Id<"users">,
          name: "Robin",
          image: undefined,
          rung: "view",
          requested_rung: "drive",
          requested_at: 500,
          updated_at: 500,
        },
      ]);
      backend.mutation(api.dispatch.dispatch, (args: any) => {
        calls.push({ action: args.action, args: args.args });
        return args.action === "changeParticipant"
          ? { status: "granted", rung: "drive" }
          : null;
      });
    },
  });
  const doc = ui.dom.window.document;
  const press = async (element: Element) => {
    await act(async () => {
      element.dispatchEvent(
        new ui.dom.window.MouseEvent("mousedown", { bubbles: true }),
      );
    });
    await act(async () => (element as HTMLElement).click());
  };
  const bell = ui.container.querySelector<HTMLElement>("button")!;
  await press(bell);
  const grant = [...ui.container.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === "Grant Drive",
  )!;
  await press(grant);
  const confirm = doc.querySelector<HTMLElement>(
    '[role="dialog"] [data-switch-confirm]',
  )!;
  expect(confirm).toBeTruthy();
  await press(confirm);
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
  expect(
    calls.filter((call) => call.action === "changeParticipant"),
  ).toMatchObject([
    {
      args: [{ kind: "grant", rung: "drive", requestedAt: 500 }],
    },
  ]);
  expect(
    useInboxStore.getState().participantRequests[PARTICIPANT],
  ).toMatchObject({ rung: "drive", requested_rung: null });
});

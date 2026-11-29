import { expect, test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import type { FunctionReturnType } from "convex/server";
import { act } from "react";
import { useInboxStore } from "../../store/inboxStore";
import { button } from "../../test-helpers/composer-control-fixture";
import { mountWeb } from "../../test-helpers/mountWeb";
import { ParticipantRequestActions } from "./participant-request-actions";

type Row = FunctionReturnType<typeof api.participants.requests>[number];

const CONVERSATION = "j57abcdefghjkmnpqrstvwxyz0123456";
const request: Row = {
  participant_id: "participant-request" as Id<"session_participants">,
  user_id: "requester" as Id<"users">,
  name: "Robin",
  image: undefined,
  rung: "view",
  requested_rung: "drive",
  requested_at: 500,
  updated_at: 500,
};

async function mount(rows: Row[] = [request]) {
  const calls: unknown[][] = [];
  const ui = await mountWeb(
    <ParticipantRequestActions
      conversationId={CONVERSATION}
      participantId={request.participant_id}
      notificationId="notification-request"
    />,
    {
      authenticated: true,
      dispatch: true,
      setup(backend) {
        backend.set(api.participants.requests, rows);
        backend.mutation(api.dispatch.dispatch, (args: any) => {
          calls.push(args.args);
          return { status: "granted", rung: "drive" };
        });
      },
    },
  );
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
  const confirm = () =>
    dialog()!.querySelector<HTMLButtonElement>("[data-switch-confirm]")!;
  return { ...ui, calls, dialog, confirm };
}

const stored = () =>
  useInboxStore.getState().participantRequests[request.participant_id];

test("Grant opens the review and writes nothing until the owner confirms", async () => {
  const ui = await mount();
  await act(() => button(ui.container, "Grant Drive").click());
  expect(stored()?.requested_rung).toBe("drive");
  expect(ui.calls).toEqual([]);
  const dialog = ui.dialog();
  expect(dialog?.textContent).toContain("Send and steer");
  expect(ui.confirm().title).toBe("Grant Drive");
  await act(() => ui.confirm().click());
  expect(stored()).toMatchObject({ rung: "drive", requested_rung: null });
  expect(ui.container.textContent).not.toContain("Grant Drive");
});

test("Refuse is one press and sends the request it answers", async () => {
  const ui = await mount();
  await act(() => button(ui.container, "Refuse").click());
  expect(ui.dialog()).toBeNull();
  expect(stored()).toMatchObject({ rung: "view", requested_rung: null });
  await act(async () => {});
  expect(JSON.stringify(ui.calls)).toContain('"requestedAt":500');
});

test("a request that changed under the review cannot be confirmed", async () => {
  const ui = await mount();
  await act(() => button(ui.container, "Grant Drive").click());
  await act(() =>
    ui.backend.set(api.participants.requests, [
      { ...request, requested_rung: "type", requested_at: 900 },
    ]),
  );
  expect(ui.confirm().title).toBe("The request changed");
  expect(ui.confirm().disabled).toBe(true);
});

test("a settled request shows no answer", async () => {
  const ui = await mount([{ ...request, requested_rung: null }]);
  expect(ui.container.textContent).toBe("");
});

import { expect, test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import type { FunctionReturnType } from "convex/server";
import { act } from "react";
import { useInboxStore } from "../../store/inboxStore";
import { flushSyncPublishes } from "../../store/syncTransaction";
import { button } from "../../test-helpers/composer-control-fixture";
import { mountWeb } from "../../test-helpers/mountWeb";
import { ParticipantRequestActions } from "./participant-request-actions";
import { grantLedger } from "../consequential/access-request-ledger";

type Row = FunctionReturnType<typeof api.participants.requests>[number];
type Call = { action: string; args: unknown[] };

const CONVERSATION = "j57abcdefghjkmnpqrstvwxyz0123456";
const NOTIFICATION = "notification-request";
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

async function mount(
  rows: Row[] = [request],
  reply: { status: string } = { status: "granted" },
  notice: { requestedAt?: number } = { requestedAt: 500 },
) {
  const requestedAt = notice.requestedAt;
  const calls: Call[] = [];
  const ui = await mountWeb(
    <ParticipantRequestActions
      conversationId={CONVERSATION}
      participantId={request.participant_id}
      requestedAt={requestedAt}
      notificationId={NOTIFICATION}
    />,
    {
      authenticated: true,
      dispatch: true,
      expectedConsoleErrors:
        reply.status === "stale" ? [/dispatch failed/] : [],
      setup(backend, store) {
        backend.set(api.participants.requests, rows);
        backend.mutation(api.dispatch.dispatch, (args: any) => {
          calls.push({ action: args.action, args: args.args });
          return args.action === "changeParticipant" ? reply : null;
        });
        store.syncTable("notifications", [
          { _id: NOTIFICATION, read: false, created_at: 1, message: "asks" },
        ] as never);
        flushSyncPublishes();
      },
    },
  );
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
  const confirm = () =>
    dialog()!.querySelector<HTMLButtonElement>("[data-switch-confirm]")!;
  const settle = () =>
    act(async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });
  return { ...ui, calls, dialog, confirm, settle };
}

const stored = () =>
  useInboxStore.getState().participantRequests[request.participant_id];
const notificationRead = () =>
  (useInboxStore.getState().notifications as Record<string, any>)[NOTIFICATION]
    ?.read;
const answers = (calls: Call[]) =>
  calls.filter((call) => call.action === "changeParticipant");

test("Grant asks first, then sends the request it answers and marks the notification read", async () => {
  const ui = await mount();
  await act(() => button(ui.container, "Grant Drive").click());
  expect(stored()?.requested_rung).toBe("drive");
  expect(ui.calls).toEqual([]);
  expect(ui.dialog()?.textContent).toContain("Send and steer");
  expect(ui.confirm().title).toBe("Grant Drive");
  await act(() => ui.confirm().click());
  expect(stored()).toMatchObject({ rung: "drive", requested_rung: null });
  await ui.settle();
  expect(answers(ui.calls)).toEqual([
    {
      action: "changeParticipant",
      args: [
        {
          kind: "grant",
          conversationId: CONVERSATION,
          participantId: request.participant_id,
          userId: request.user_id,
          rung: "drive",
          requestedAt: 500,
        },
      ],
    },
  ]);
  expect(notificationRead()).toBe(true);
  expect(ui.container.textContent).not.toContain("Grant Drive");
});

test("Refuse is one press and sends the request it answers", async () => {
  const ui = await mount();
  await act(() => button(ui.container, "Refuse").click());
  expect(ui.dialog()).toBeNull();
  expect(stored()).toMatchObject({ rung: "view", requested_rung: null });
  await ui.settle();
  expect(answers(ui.calls)[0]?.args[0]).toMatchObject({
    kind: "refuse",
    requestedAt: 500,
  });
  expect(notificationRead()).toBe(true);
});

test("a stale answer puts the request back and leaves the notification unread", async () => {
  const ui = await mount([request], { status: "stale" });
  await act(() => button(ui.container, "Refuse").click());
  await ui.settle();
  expect(stored()).toMatchObject({ rung: "view", requested_rung: "drive" });
  expect(notificationRead()).toBe(false);
  expect(button(ui.container, "Refuse")).toBeTruthy();
});

test.each([
  ["a newer request", { requested_at: 900 }],
  ["a new rung asked for", { requested_rung: "type" as const }],
  ["a rung changed elsewhere", { rung: "suggest" as const }],
])("%s under the review cannot be confirmed", async (_label, change) => {
  const ui = await mount();
  await act(() => button(ui.container, "Grant Drive").click());
  await act(() =>
    ui.backend.set(api.participants.requests, [{ ...request, ...change }]),
  );
  await act(async () => flushSyncPublishes());
  expect(ui.dialog()).not.toBeNull();
  expect(ui.confirm().title).toBe("The request changed");
  expect(ui.confirm().disabled).toBe(true);
  expect(answers(ui.calls)).toEqual([]);
});

test("an answered notification stays closed when the person asks again", async () => {
  const ui = await mount([{ ...request, requested_at: 900 }]);
  expect(ui.container.textContent).toBe("");
});

test("a notification without its request time shows no answer", async () => {
  const ui = await mount([request], undefined, {});
  expect(ui.container.textContent).toBe("");
});

test("a settled request syncs into the store and shows no answer", async () => {
  const ui = await mount([{ ...request, requested_rung: null }]);
  expect(stored()).toMatchObject({
    _id: request.participant_id,
    requested_rung: null,
  });
  expect(ui.container.textContent).toBe("");
});

test("after a refusal on the default rung, the same person's next request can be answered", async () => {
  const first = { ...request, rung: null, requested_at: 500 };
  const ui = await mountWeb(
    <>
      <div data-notice="first">
        <ParticipantRequestActions
          conversationId={CONVERSATION}
          participantId={request.participant_id}
          requestedAt={500}
          notificationId={NOTIFICATION}
        />
      </div>
      <div data-notice="second">
        <ParticipantRequestActions
          conversationId={CONVERSATION}
          participantId={request.participant_id}
          requestedAt={900}
          notificationId="notification-second"
        />
      </div>
    </>,
    {
      authenticated: true,
      dispatch: true,
      setup(backend) {
        backend.set(api.participants.requests, [first]);
        backend.mutation(api.dispatch.dispatch, (args: any) =>
          args.action === "changeParticipant" ? { status: "refused" } : null,
        );
      },
    },
  );
  const notice = (name: string) =>
    ui.container.querySelector<HTMLElement>(`[data-notice="${name}"]`)!;
  await act(() => button(notice("first"), "Refuse").click());
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
  await act(() =>
    ui.backend.set(api.participants.requests, [
      { ...first, requested_rung: null, requested_at: null },
    ]),
  );
  await act(async () => flushSyncPublishes());
  await act(() =>
    ui.backend.set(api.participants.requests, [
      { ...first, requested_rung: "drive", requested_at: 900 },
    ]),
  );
  await act(async () => flushSyncPublishes());
  expect(stored()).toMatchObject({
    requested_rung: "drive",
    requested_at: 900,
  });
  expect(button(notice("second"), "Grant Drive")).toBeTruthy();
  expect(button(notice("second"), "Refuse")).toBeTruthy();
  expect(notice("first").textContent).toBe("");
});

test("a Type grant warns that the terminal screen may show secrets", () => {
  const rows = grantLedger({
    name: "Robin",
    rung: "drive",
    requested_rung: "type",
  }).rows.map((row) => `${row.k}: ${row.v}`);
  expect(rows).toContain("Sees: Your terminal screen");
  expect(rows).toContain("Secrets: Automatic hiding can miss secrets");
  expect(
    grantLedger({ name: "Robin", rung: "view", requested_rung: "drive" }).rows,
  ).toHaveLength(2);
});

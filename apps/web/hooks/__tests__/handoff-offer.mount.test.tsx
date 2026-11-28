import { api } from "@codecast/convex/convex/_generated/api";
import { expect, test } from "bun:test";
import { act } from "react";
import { toast } from "sonner";
import { flushSyncPublishes } from "../../store/syncTransaction";
import { declareViewNav } from "../../store/viewNav";
import { mountWeb } from "../../test-helpers/mountWeb";
import { waitForDom } from "../../test-helpers/waitForDom";
import { useHandoffOffer } from "../use-handoff-offer";

const PLAN = "p".repeat(32);
const IMPLEMENTATION = "q".repeat(32);
const OTHER = "r".repeat(32);

const boot = {
  dispatch: true,
  setup: (backend) => {
    backend.mutation(api.dispatch.dispatch, null);
  },
} satisfies Parameters<typeof mountWeb>[1];

function Offer() {
  useHandoffOffer();
  return null;
}

const toasts = () =>
  [...document.querySelectorAll("[data-sonner-toast]")].filter((toast) =>
    toast.textContent?.includes("handed off to an implementation session"),
  );

async function settledToasts() {
  const sentinel = `sentinel-${Math.random()}`;
  await act(async () => {
    toast(sentinel);
  });
  await act(() =>
    waitForDom(document.body, () =>
      [...document.querySelectorAll("[data-sonner-toast]")].some((node) =>
        node.textContent?.includes(sentinel),
      ),
    ),
  );
}

async function mountOnPlan() {
  const ui = await mountWeb(<Offer />, boot);
  const store = () => ui.store.getState();
  await act(async () => {
    store().syncRecord("sessions", IMPLEMENTATION, {
      _id: IMPLEMENTATION,
      title: "Build",
      started_at: 2,
    } as any);
    flushSyncPublishes();
    store().syncRecord("sessions", PLAN, {
      _id: PLAN,
      title: "Plan",
      started_at: 1,
    } as any);
    flushSyncPublishes();
    store().navigateToSession(PLAN);
  });
  return { ui, store };
}

test("the current session handed off elsewhere offers the implementation, and Open goes there", async () => {
  const { ui, store } = await mountOnPlan();
  await act(async () => {
    store().syncRecord("sessions", PLAN, {
      _id: PLAN,
      title: "Plan",
      started_at: 1,
      inbox_dismissed_at: 5,
      implementation_session: { _id: IMPLEMENTATION, title: "Build" },
    } as any);
    flushSyncPublishes();
  });
  await act(() => waitForDom(document.body, () => toasts().length === 1));
  const open = [...toasts()[0]!.querySelectorAll("button")].find(
    (button) => button.textContent === "Open",
  );
  await act(async () => open!.click());
  expect(store().currentSessionId).toBe(IMPLEMENTATION);
  await ui.close();
});

test("the offer waits for an implementation that arrives after the dismissal, and comes once", async () => {
  const { ui, store } = await mountOnPlan();
  await act(async () => {
    store().syncRecord("sessions", PLAN, {
      _id: PLAN,
      started_at: 1,
      inbox_dismissed_at: 5,
    } as any);
    flushSyncPublishes();
  });
  expect(toasts()).toHaveLength(0);
  await act(async () => {
    store().syncRecord("sessions", PLAN, {
      _id: PLAN,
      started_at: 1,
      inbox_dismissed_at: 5,
      implementation_session: { _id: IMPLEMENTATION },
    } as any);
    flushSyncPublishes();
  });
  await act(() => waitForDom(document.body, () => toasts().length === 1));
  await act(async () => {
    store().syncRecord("sessions", PLAN, {
      _id: PLAN,
      started_at: 1,
      inbox_dismissed_at: 6,
      implementation_session: { _id: OTHER, title: "Another" },
    } as any);
    flushSyncPublishes();
  });
  await settledToasts();
  expect(toasts()).toHaveLength(1);
  await ui.close();
});

test("opening a session that was already handed off offers nothing", async () => {
  const ui = await mountWeb(<Offer />, boot);
  const store = () => ui.store.getState();
  await act(async () => {
    store().syncRecord("sessions", OTHER, {
      _id: OTHER,
      started_at: 1,
      inbox_dismissed_at: 5,
      implementation_session: { _id: IMPLEMENTATION },
    } as any);
    flushSyncPublishes();
    store().navigateToSession(OTHER);
  });
  expect(store().viewingDismissedId).toBe(OTHER);
  await settledToasts();
  expect(toasts()).toHaveLength(0);
  await ui.close();
});

test("a window that boots onto a session already handed off offers nothing", async () => {
  const ui = await mountWeb(<Offer />, boot);
  const store = () => ui.store.getState();
  await act(async () => {
    store().syncRecord("sessions", OTHER, {
      _id: OTHER,
      started_at: 1,
      inbox_dismissed_at: 5,
      implementation_session: { _id: IMPLEMENTATION },
    } as any);
    flushSyncPublishes();
    declareViewNav("boot-restore");
    ui.store.setState({ currentSessionId: OTHER });
  });
  expect(store().currentSessionId).toBe(OTHER);
  await settledToasts();
  expect(toasts()).toHaveLength(0);
  await ui.close();
});

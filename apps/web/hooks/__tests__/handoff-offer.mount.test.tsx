import { api } from "@codecast/convex/convex/_generated/api";
import { expect, test } from "bun:test";
import { act } from "react";
import { toast } from "sonner";
import { flushSyncPublishes } from "../../store/syncTransaction";
import { declareViewNav } from "../../store/viewNav";
import { mountWeb } from "../../test-helpers/mountWeb";
import { waitForDom } from "../../test-helpers/waitForDom";
import { useHandoffOffer } from "../use-handoff-offer";
import { applyInboxListPayload } from "../useLiveInboxSessions";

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

const implementation = { _id: IMPLEMENTATION, title: "Build", started_at: 2 };
const activePlan = { _id: PLAN, title: "Plan", started_at: 1 };
const handedOffPlan = {
  ...activePlan,
  inbox_dismissed_at: 5,
  implementation_session: { _id: IMPLEMENTATION, title: "Build" },
};

async function mountSignedIn(viewer: string) {
  const ui = await mountWeb(<Offer />, boot);
  const store = () => ui.store.getState();
  await act(async () => {
    store().syncTable("currentUser", { _id: viewer } as any);
    flushSyncPublishes();
  });
  const serverList = async (sessions: Record<string, unknown>[]) => {
    await act(async () => {
      applyInboxListPayload({ sessions });
      flushSyncPublishes();
    });
  };
  const cache = async (row: Record<string, unknown>) => {
    await act(async () => {
      store().syncRecord("sessions", String(row._id), row as any);
      flushSyncPublishes();
    });
  };
  return { ui, store, serverList, cache };
}

async function mountOnPlan(viewer: string) {
  const mounted = await mountSignedIn(viewer);
  await mounted.serverList([implementation, activePlan]);
  await act(async () => {
    mounted.store().navigateToSession(PLAN);
  });
  return mounted;
}

test("the current session handed off elsewhere offers the implementation, and Open goes there", async () => {
  const { ui, store, serverList } = await mountOnPlan("viewer-open");
  await serverList([implementation, handedOffPlan]);
  await act(() => waitForDom(document.body, () => toasts().length === 1));
  const open = [...toasts()[0]!.querySelectorAll("button")].find(
    (button) => button.textContent === "Open",
  );
  await act(async () => open!.click());
  expect(store().currentSessionId).toBe(IMPLEMENTATION);
  await ui.close();
});

test("the offer waits for an implementation that arrives after the dismissal, and comes once", async () => {
  const { ui, cache } = await mountOnPlan("viewer-wait");
  await cache({ _id: PLAN, started_at: 1, inbox_dismissed_at: 5 });
  expect(toasts()).toHaveLength(0);
  await cache({
    _id: PLAN,
    started_at: 1,
    inbox_dismissed_at: 5,
    implementation_session: { _id: IMPLEMENTATION },
  });
  await act(() => waitForDom(document.body, () => toasts().length === 1));
  await cache({
    _id: PLAN,
    started_at: 1,
    inbox_dismissed_at: 6,
    implementation_session: { _id: OTHER, title: "Another" },
  });
  await settledToasts();
  expect(toasts()).toHaveLength(1);
  await ui.close();
});

test("a handoff restored and dismissed again is not offered a second time", async () => {
  const { ui, serverList } = await mountOnPlan("viewer-twice");
  await serverList([implementation, handedOffPlan]);
  await act(() => waitForDom(document.body, () => toasts().length === 1));
  await serverList([implementation, activePlan]);
  await serverList([
    implementation,
    { ...handedOffPlan, inbox_dismissed_at: 9 },
  ]);
  await settledToasts();
  expect(toasts()).toHaveLength(1);
  await ui.close();
});

test("opening a session that was already handed off offers nothing until it is handed off again", async () => {
  const { ui, store, serverList } = await mountSignedIn("viewer-peek");
  await serverList([implementation, { ...handedOffPlan, _id: OTHER }]);
  await act(async () => {
    store().navigateToSession(OTHER);
  });
  expect(store().viewingDismissedId).toBe(OTHER);
  await settledToasts();
  expect(toasts()).toHaveLength(0);
  await serverList([implementation, { ...activePlan, _id: OTHER }]);
  await serverList([
    implementation,
    {
      ...handedOffPlan,
      _id: OTHER,
      implementation_session: { _id: PLAN, title: "Again" },
    },
  ]);
  await act(() => waitForDom(document.body, () => toasts().length === 1));
  await ui.close();
});

test("a window that boots onto a session already handed off offers nothing", async () => {
  const { ui, store, serverList } = await mountSignedIn("viewer-boot");
  await serverList([implementation, { ...handedOffPlan, _id: OTHER }]);
  await act(async () => {
    declareViewNav("boot-restore");
    ui.store.setState({ currentSessionId: OTHER });
  });
  expect(store().currentSessionId).toBe(OTHER);
  await settledToasts();
  expect(toasts()).toHaveLength(0);
  await ui.close();
});

test("a warm reload whose cached row is active offers nothing when the first server list says it was handed off", async () => {
  const { ui, store, cache, serverList } = await mountSignedIn("viewer-warm");
  await cache(implementation);
  await cache(activePlan);
  await act(async () => {
    declareViewNav("boot-restore");
    ui.store.setState({ currentSessionId: PLAN });
  });
  expect(store().currentSessionId).toBe(PLAN);
  await serverList([implementation, handedOffPlan]);
  await settledToasts();
  expect(toasts()).toHaveLength(0);
  await ui.close();
});

test("an unfocused follower window leaves the offer to another window", async () => {
  const { ui, serverList } = await mountOnPlan("viewer-follower");
  const hasFocus = document.hasFocus;
  document.hasFocus = () => false;
  try {
    await act(async () => {
      ui.store.setState({ syncRole: "follower" });
    });
    await serverList([implementation, handedOffPlan]);
    await settledToasts();
    expect(toasts()).toHaveLength(0);
  } finally {
    document.hasFocus = hasFocus;
  }
  await ui.close();
});

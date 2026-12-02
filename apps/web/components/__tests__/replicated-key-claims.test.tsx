import { afterEach, expect, test } from "bun:test";
import {
  installDom,
  installMissingBackend,
  seedViewer,
} from "../../test-helpers/missingBackend";

const { mountSurface } = installDom("https://app.test/inbox");
await installMissingBackend();
await seedViewer();

const React = await import("react");
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../store/inboxStore");
const { createFollowerDemand } = await import("../../store/follower-demand");
const { useRouteKeyGroups } = await import("../../hooks/use-route-key-groups");
const { RoutePane } = await import("../RoutePane");
const { SettingsModal } = await import("../settings/SettingsModal");

const act: <T>(callback: () => T | Promise<T>) => Promise<T> = (React as any)
  .act;
const demands: Array<ReturnType<typeof createFollowerDemand>> = [];
afterEach(() => {
  for (const demand of demands.splice(0)) demand.stop();
  useInboxStore.setState({ tabs: [], activeTabId: null } as never);
  useInboxStore.getState().closeSettingsModal();
});

function watchClaims() {
  const demand = createFollowerDemand({
    initial: [],
    announce: () => {},
    evict: () => {},
    protects: () => false,
    graceMs: 1,
  });
  demands.push(demand);
  return (key: string) => demand.wanted().has(key);
}

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

const tab = (path: string) => ({
  id: "claims-tab",
  title: "Claims",
  path,
  createdAt: 1,
});

function RouteClaims() {
  useRouteKeyGroups();
  return null;
}

test("route claims follow a tab navigation the router never sees", async () => {
  useInboxStore.setState({
    tabs: [tab("/chat")],
    activeTabId: "claims-tab",
  } as never);
  const holds = watchClaims();
  const ui = await mountSurface(
    <MemoryRouter initialEntries={["/inbox"]}>
      <RouteClaims />
    </MemoryRouter>,
  );
  try {
    expect(holds("chatSlackLinks")).toBe(true);
    expect(holds("taskComments")).toBe(false);
    await act(async () => {
      useInboxStore.setState({ tabs: [tab("/tasks")] } as never);
    });
    await settle();
    expect(holds("taskComments")).toBe(true);
    expect(holds("chatSlackLinks")).toBe(false);
  } finally {
    await ui.unmount();
  }
});

test("a split pane claims the groups of its own route while it is mounted", async () => {
  const holds = watchClaims();
  const ui = await mountSurface(
    <MemoryRouter initialEntries={["/inbox"]}>
      <RoutePane tabId="split" path="/people" isActive={false} />
    </MemoryRouter>,
  );
  try {
    expect(holds("orgProposals")).toBe(true);
  } finally {
    await ui.unmount();
  }
  await settle();
  expect(holds("orgProposals")).toBe(false);
});

test("the settings modal claims the settings groups only while it is open", async () => {
  const holds = watchClaims();
  const ui = await mountSurface(
    <MemoryRouter initialEntries={["/inbox"]}>
      <SettingsModal />
    </MemoryRouter>,
  );
  try {
    expect(holds("accountPool")).toBe(false);
    await act(async () => {
      useInboxStore.getState().openSettingsModal("general");
    });
    expect(holds("accountPool")).toBe(true);
    expect(holds("agentDefinitions")).toBe(true);
    await act(async () => {
      useInboxStore.getState().closeSettingsModal();
    });
    await settle();
    expect(holds("accountPool")).toBe(false);
  } finally {
    await ui.unmount();
  }
});

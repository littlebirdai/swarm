import { expect, test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import { getFunctionName } from "convex/server";
import { webBuilders } from "../../test-helpers/builders";
import { mountWeb } from "../../test-helpers/mountWeb";
import { useInboxStore } from "../../store/inboxStore";
import { useLiveInboxSessions } from "../useLiveInboxSessions";

const timeout = new Error(
  "Function execution timed out (maximum duration: 1s)",
);

function Probe() {
  const { loading } = useLiveInboxSessions();
  return <span>{loading ? "loading" : "ready"}</span>;
}

test("a panel host reads the list once, holds no subscription, and keeps the cached rows on a server error", async () => {
  const cached = webBuilders(
    "useLiveInboxSessions.error.test.tsx",
  ).session.build();
  const { backend, clock, container, store } = await mountWeb(<Probe />, {
    clock: true,
    setup: (backend, state) => {
      state.syncTable("sessions", [cached]);
      useInboxStore.setState({ syncRole: "host" });
      backend.set(api.inboxLists.listInboxSessions, timeout);
    },
  });
  await clock!.advance(1);
  const reads = backend.queryRequests.filter(
    ({ name }) => name === getFunctionName(api.inboxLists.listInboxSessions),
  );
  expect(reads.length).toBeGreaterThan(0);
  for (const { args } of reads) expect(args).toHaveProperty("_probe");
  expect(container.textContent).toBe("loading");
  expect(Object.keys(store.getState().sessions)).toEqual([cached._id]);
});

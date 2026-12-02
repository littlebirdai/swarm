import { afterEach, expect, test } from "bun:test";
import { webBuilders } from "../../test-helpers/builders";
import { useInboxStore } from "../../store/inboxStore";
import {
  __inboxAuthoritySimSlots,
  markInboxAuthoritative,
} from "../../store/inbox-authority";
import { unheldLivenessFetcher } from "../useSyncInboxSessions";
import { inboxCrawlWsKey, syncMetaKey } from "../syncMetaKeys";

const ME = "viewer";
const { session } = webBuilders("unheld-liveness-fetcher.test.ts");
const authority = __inboxAuthoritySimSlots();

afterEach(() => authority.set(authority.fresh()));

function stampFloor() {
  useInboxStore.setState({
    syncMeta: {
      ...useInboxStore.getState().syncMeta,
      [syncMetaKey("sessions", inboxCrawlWsKey(ME))]: { backfilledAt: 1 },
    },
  });
}

function backend(rows: Record<string, unknown>[]) {
  const requested: string[][] = [];
  return {
    requested,
    convex: {
      query: async (_query: unknown, args: { ids: string[] }) => {
        requested.push(args.ids);
        return {
          status: "ok",
          sessions: rows.filter((row) => args.ids.includes(String(row._id))),
        };
      },
    },
  };
}

test("an overlay row that entered the window without a log action is read by ID once", async () => {
  const entered = session.build({ user_id: ME, title: "Back to work" });
  const child = session.build({ user_id: ME, is_subagent: true });
  const { convex, requested } = backend([entered, child]);
  const fetchUnheld = unheldLivenessFetcher(convex);
  useInboxStore.getState().syncTable("currentUser", { _id: ME });
  const liveness = {
    [entered._id]: { bucket: "working" },
    [child._id]: { agent_status: "working" },
  };

  await fetchUnheld(liveness);
  expect(requested).toEqual([]);

  markInboxAuthoritative(ME);
  await fetchUnheld(liveness);
  expect(requested).toEqual([]);

  stampFloor();
  await fetchUnheld(liveness);
  expect(requested).toEqual([[entered._id]]);
  expect(useInboxStore.getState().sessions[entered._id]?.title).toBe(
    "Back to work",
  );
  expect(useInboxStore.getState().sessions[child._id]).toBeUndefined();

  await fetchUnheld(liveness);
  expect(requested).toHaveLength(1);
});

test("an overlay row that the server refuses by ID is not read again", async () => {
  const refused = session.build({ user_id: "someone-else" });
  const { convex, requested } = backend([]);
  const fetchUnheld = unheldLivenessFetcher(convex);
  useInboxStore.getState().syncTable("currentUser", { _id: ME });
  markInboxAuthoritative(ME);
  stampFloor();
  const liveness = { [refused._id]: { bucket: "needs_input" } };
  await fetchUnheld(liveness);
  await fetchUnheld(liveness);
  expect(requested).toEqual([[refused._id]]);
});

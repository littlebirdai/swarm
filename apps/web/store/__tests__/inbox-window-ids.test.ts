import { expect, jest, test } from "bun:test";
import { INBOX_WINDOW_CAPS } from "@codecast/inbox/inboxProjection";
import { webBuilders } from "../../test-helpers/builders";
import { useInboxStore, type InboxSession } from "../inboxStore";
import { trackInboxWindow } from "../../hooks/useLiveInboxSessions";
import { inboxWindowIds } from "../inbox/view/inbox-membership";

const ME = "viewer";
const EPOCH = 1_800_000_000_000;
const { session } = webBuilders("inbox-window-ids.test.ts");

function recent(index: number, over: Partial<InboxSession> = {}) {
  return session.build({
    user_id: ME,
    status: "active",
    title: `Session ${index}`,
    message_count: 3,
    updated_at: EPOCH - index * 60_000,
    ...over,
  } as Partial<InboxSession>) as InboxSession;
}

function byId(rows: InboxSession[]): Record<string, InboxSession> {
  return Object.fromEntries(rows.map((row) => [row._id, row]));
}

test("a new session entering a full recent window replaces the oldest one", () => {
  const cap = INBOX_WINDOW_CAPS.recent;
  const rows = Array.from({ length: cap }, (_, i) => recent(i + 1));
  const before = inboxWindowIds(byId(rows), ME, EPOCH);
  expect(before).toHaveLength(cap);
  const oldest = rows.at(-1)!._id;
  expect(before).toContain(oldest);
  const entered = recent(0);
  const after = inboxWindowIds(byId([...rows, entered]), ME, EPOCH);
  expect(after).toHaveLength(cap);
  expect(after).toContain(entered._id);
  expect(after).not.toContain(oldest);
});

test("subagent children ride their member parent, and not a dismissed one", () => {
  const parent = recent(1);
  const child = recent(2, {
    is_subagent: true,
    parent_conversation_id: parent._id,
  } as Partial<InboxSession>);
  const empty = recent(3, {
    is_subagent: true,
    parent_conversation_id: parent._id,
    message_count: 0,
  } as Partial<InboxSession>);
  const ids = inboxWindowIds(byId([parent, child, empty]), ME, EPOCH);
  expect(ids).toEqual([parent._id, child._id]);
  const dismissed = {
    ...parent,
    inbox_dismissed_at: EPOCH - 1,
  } as InboxSession;
  expect(inboxWindowIds(byId([dismissed, child]), ME, EPOCH)).toEqual([
    dismissed._id,
  ]);
});

test("a teammate's row is never in the personal window", () => {
  const mine = recent(1);
  const theirs = recent(2, { user_id: "teammate", team_id: "team" });
  expect(inboxWindowIds(byId([mine, theirs]), ME, EPOCH)).toEqual([mine._id]);
});

test("the host keeps the live window set current as log rows arrive", () => {
  jest.useFakeTimers();
  const now = Date.now();
  const first = recent(1, { updated_at: now - 60_000 });
  const arrived = recent(0, { updated_at: now - 1_000 });
  const state = useInboxStore.getState();
  useInboxStore.setState({ syncRole: "host" });
  state.syncTable("currentUser", { _id: ME });
  state.syncTable("sessions", [first]);
  const stop = trackInboxWindow({ query: async () => ({ sessions: [] }) });
  try {
    useInboxStore.getState().syncTable("sessions", [arrived]);
    jest.advanceTimersByTime(3_000);
    expect(new Set(useInboxStore.getState().liveInboxIdList)).toEqual(
      new Set([first._id, arrived._id]),
    );
  } finally {
    stop();
    jest.useRealTimers();
  }
});

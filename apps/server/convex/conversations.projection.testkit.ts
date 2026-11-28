// Shared fixtures for the inbox projection tests (conversations.projection.test.ts
// and conversations.liveDerivation.test.ts). A .testkit.ts name keeps the Convex
// bundler from deploying it.
import { inboxEpoch } from "@codecast/inbox/inboxProjection";
import { makeFakeDb } from "./testDb";

export const ME = "users_me";
export const MIN = 60 * 1000;
export const H = 60 * MIN;
// Twenty-five seconds into a minute, so the epoch (the placement clock) and
// as_of (the execution clock) differ and the tests can tell them apart.
export const NOW = 1_800_000_000_000 + 25_000;
export const EPOCH = inboxEpoch(NOW);

export const LIVENESS_FIELDS = ["agent_status", "is_idle", "awaiting_input"];

export function conv(id: string, overrides: Record<string, any> = {}) {
  return {
    _id: `conversations_${id}`,
    user_id: ME,
    status: "active",
    updated_at: EPOCH - 2 * H,
    started_at: EPOCH - 3 * H,
    message_count: 4,
    last_message_role: "assistant",
    title: `Session ${id}`,
    ...overrides,
  };
}

export function db(tables: Record<string, any[]>) {
  return makeFakeDb({
    users: [{ _id: ME, name: "Me", email: "me@example.com" }],
    session_owners: [],
    managed_sessions: [],
    messages: [],
    session_decisions: [],
    decision_inbox: [],
    ...tables,
  });
}

// Every db read, by table (plus the index name for queries): what an execution costs.
export function countingCtx(fake: any) {
  const ops: string[] = [];
  const docs: Record<string, number> = {};
  const addDocs = (table: string, n: number) => {
    docs[table] = (docs[table] ?? 0) + n;
  };
  const origQuery = fake.query.bind(fake);
  const origGet = fake.get.bind(fake);
  fake.query = (table: string) => {
    const b = origQuery(table);
    const origWithIndex = b.withIndex.bind(b);
    b.withIndex = (name: string, fn?: any) => {
      ops.push(`${table}.${name}`);
      return origWithIndex(name, fn);
    };
    const wrapOne = (method: "first" | "unique") => {
      const orig = b[method].bind(b);
      b[method] = async () => {
        const row = await orig();
        if (row) addDocs(table, 1);
        return row;
      };
    };
    wrapOne("first");
    wrapOne("unique");
    for (const method of ["collect", "take"] as const) {
      const orig = b[method].bind(b);
      b[method] = async (...args: any[]) => {
        const rows = await orig(...args);
        addDocs(table, rows.length);
        return rows;
      };
    }
    const origPaginate = b.paginate.bind(b);
    b.paginate = async (o: any) => {
      const page = await origPaginate(o);
      addDocs(table, page.page.length);
      return page;
    };
    return b;
  };
  fake.get = async (id: any) => {
    ops.push("get");
    const row = await origGet(id);
    if (row) addDocs("get", 1);
    return row;
  };
  return { ctx: { db: fake }, ops, docs };
}

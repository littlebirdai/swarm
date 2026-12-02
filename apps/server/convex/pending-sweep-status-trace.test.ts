import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { UNCONFIRMED_DELIVERY_REASON } from "@codecast/sessions/pendingStatus";
import { internal } from "./_generated/api";
import { serverTest } from "../test-helpers/database.testkit";
import { fixtureRows, type NewRow } from "../test-helpers/rows.testkit";

const now = 1_750_000_000_000;
const minute = 60_000;
const age = 35 * minute;
let limiterShard: ReturnType<typeof spyOn>;

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(now);
  limiterShard = spyOn(Math, "random").mockReturnValue(0.5);
});

afterEach(() => {
  limiterShard.mockRestore();
  jest.clearAllTimers();
  jest.useRealTimers();
});

type Write = {
  id: string;
  fields: Record<string, unknown>;
  operation?: "insert";
};
type AsyncSyscall = (operation: string, args: string) => Promise<string>;

async function recordWrites<T>(run: () => Promise<T>) {
  const runtime = (globalThis as unknown as { Convex: object }).Convex;
  const original = Object.getOwnPropertyDescriptor(runtime, "asyncSyscall")!;
  const writes: Write[] = [];
  const tracked = ["conversations", "pending_messages", "messages"];
  Object.defineProperty(runtime, "asyncSyscall", {
    ...original,
    get() {
      const call: AsyncSyscall = original.get!.call(runtime);
      return async (operation: string, json: string) => {
        const result = await call(operation, json);
        if (operation !== "1.0/insert" && operation !== "1.0/shallowMerge")
          return result;
        const { table, id, value } = JSON.parse(json);
        if (tracked.some((name) => table === name || id?.endsWith(name))) {
          writes.push({
            id: id ?? JSON.parse(result)._id,
            fields: value,
            ...(operation === "1.0/insert" ? { operation: "insert" } : {}),
          });
        }
        return result;
      };
    },
  });
  try {
    return { result: await run(), writes };
  } finally {
    Object.defineProperty(runtime, "asyncSyscall", original);
  }
}

async function seed(
  options: {
    readiness?: "idle" | "working" | "gone" | "offline";
    sender?: "active" | "completed";
    conversation?: Partial<NewRow<"conversations">>;
    message?: Partial<NewRow<"pending_messages">>;
  } = {},
) {
  const t = serverTest();
  const ids = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "pending healer status replay");
    const user = await rows.user();
    const conversation = await rows.conversation(user, {
      has_pending_messages: true,
      ...options.conversation,
    });
    if (options.readiness === "idle" || options.readiness === "working")
      await rows.session(user, {
        conversation_id: conversation,
        agent_status: options.readiness,
        last_heartbeat: now,
      });
    if (options.readiness === "gone") await db.delete(conversation);
    const sender = options.sender ? await rows.user() : null;
    const source = sender
      ? await rows.conversation(sender, { status: options.sender })
      : undefined;
    const receipt =
      sender && source && options.sender === "active"
        ? await db.insert("pending_messages", {
            conversation_id: source,
            from_user_id: sender,
            status: "pending",
            content: "Previous receipt",
            created_at: now - age,
            retry_count: 0,
          })
        : undefined;
    const message = await db.insert("pending_messages", {
      from_user_id: sender ?? user,
      owner_user_id: user,
      conversation_id: conversation,
      from_conversation_id: source,
      sender_notice_id: receipt,
      status: "injected",
      content: "Queued input",
      created_at: now - age,
      retry_count: 3,
      ...options.message,
    });
    return { user, conversation, message, receipt };
  });
  return {
    t,
    ...ids,
    sweep: () =>
      recordWrites(() =>
        t.mutation(internal.pendingMessages.applyStuckMessages, {
          ids: [ids.message],
          now,
          allowHostedWake: true,
        }),
      ),
    readMessage: () => t.run(({ db }) => db.get(ids.message)),
  };
}

test("the sweep leaves a daemon conversation's input to the delivery protocol", async () => {
  const { sweep, readMessage } = await seed({
    readiness: "idle",
    message: { status: "pending" },
  });
  const { result, writes } = await sweep();
  expect(result.acted).toEqual([]);
  expect(writes).toEqual([]);
  expect((await readMessage())?.status).toBe("pending");
});

test("bulk cancellation keeps its dry run and preserves the unconfirmed reason", async () => {
  const { t, user, conversation, message, readMessage } = await seed({
    message: {
      status: "failed",
      delivery_disposition_reason: UNCONFIRMED_DELIVERY_REASON,
    },
  });
  const injected = await t.run(({ db }) =>
    db.insert("pending_messages", {
      conversation_id: conversation,
      from_user_id: user,
      status: "injected",
      content: "Submitted",
      created_at: now - age + 1,
      retry_count: 0,
      paste_verified_at: now - age + 2,
    }),
  );
  for (const dry_run of [true, false]) {
    const { result, writes } = await recordWrites(() =>
      t.mutation(internal.pendingMessages.cancelOldPendingMessages, {
        older_than_ms: minute,
        dry_run,
      }),
    );
    expect(result).toEqual({
      cancelled: 2,
      matched: 2,
      conversations: 1,
      has_more: false,
      dry_run,
    });
    expect(writes).toEqual(
      dry_run
        ? []
        : [
            { id: message, fields: { status: "cancelled" } },
            { id: injected, fields: { status: "cancelled" } },
            { id: conversation, fields: { has_pending_messages: false } },
          ],
    );
    expect(await readMessage()).toMatchObject({
      status: dry_run ? "failed" : "cancelled",
      delivery_disposition_reason: UNCONFIRMED_DELIVERY_REASON,
    });
  }
});

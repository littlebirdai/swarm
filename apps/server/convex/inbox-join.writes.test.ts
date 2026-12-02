import { describe, expect, test } from "bun:test";
import { makeChangeTrackedDb } from "./changeLog";
import { collectInboxSessionsByIds } from "./inboxShelves";
import { computeInboxSessions } from "./lib/inboxCompute";
import { makeSyncAckCollector, userScopeKey } from "./lib/sync-log.state";
import { INBOX_FACT_FIELDS } from "@codecast/inbox/inboxFields";
import { withSyncStore } from "../test-helpers/syncLog.testkit";
import type { Id } from "./_generated/dataModel";

const overlayOwned = new Set<string>(INBOX_FACT_FIELDS);
const bodyOf = (row: any) =>
  Object.fromEntries(
    Object.entries(JSON.parse(JSON.stringify(row ?? {}))).filter(
      ([key]) => !overlayOwned.has(key),
    ),
  );

async function rowsOf(ctx: { db: any }, viewer: Id<"users">, ids: string[]) {
  const list = await computeInboxSessions(ctx, viewer, {
    show_all: true,
    includeLiveness: false,
    fastFieldsInOverlay: true,
  });
  const byIds = await collectInboxSessionsByIds(ctx, viewer, ids);
  const find = (rows: any[], id: string) =>
    rows.find((row: any) => String(row._id) === id);
  return ids.map((id) => ({
    id,
    list: find(list.sessions, id),
    byIds: find(byIds.sessions, id),
  }));
}

describe("joined inbox fields stay fresh through the sync log", () => {
  test("a joined source change stamps its dependents and the by-ID row matches the list row", async () => {
    await withSyncStore(async ({ db, actions, users, rowsFor }) => {
      const tdb = makeChangeTrackedDb(db, makeSyncAckCollector());
      const rows = rowsFor(tdb);
      const recent = { updated_at: Date.now(), started_at: Date.now() };
      await db.patch(users.one, { name: "Owner One", email: "one@x.test" });
      await db.patch(users.two, { name: "Author Two", email: "two@x.test" });
      const plan = await rows.plan(users.one, { title: "Plan A" });
      const task = await rows.task(users.one, { title: "Task A" });
      const run = await db.insert("workflow_runs", {
        user_id: users.one,
        status: "running",
        workflow_name: "Flow A",
        created_at: 1,
        updated_at: 1,
        node_statuses: [],
      } as any);
      const parent = await rows.conversation(users.one, {
        ...recent,
        title: "Parent",
        message_count: 3,
        active_plan_id: plan,
        active_task_id: task,
        workflow_run_id: run,
        owner_user_id: users.one,
      });
      const handoff = await rows.conversation(users.one, {
        ...recent,
        title: "Implementation",
        message_count: 2,
        parent_conversation_id: parent,
        parent_message_uuid: "plan-handoff",
      });
      const child = await rows.conversation(users.one, {
        ...recent,
        title: "Subagent",
        message_count: 2,
        is_subagent: true,
        parent_conversation_id: parent,
      });
      const successor = await rows.conversation(users.one, {
        ...recent,
        title: "Successor",
        message_count: 1,
        handed_off_from_conversation_id: parent,
      });
      await tdb.patch(parent, { handed_off_to_conversation_id: successor });

      const stampOf = async (id: Id<"conversations">) =>
        (await db.get(id))?.joins_changed_at ?? null;
      const ids = [parent, handoff, child, successor].map(String);
      const settle = async () => {
        for (const row of await rowsOf({ db }, users.one, ids)) {
          expect(row.list, row.id).toBeDefined();
          expect(bodyOf(row.byIds), row.id).toEqual(bodyOf(row.list));
        }
      };
      await settle();

      const before = await stampOf(parent);
      const write = () => makeChangeTrackedDb(db, makeSyncAckCollector());
      await write().patch(plan, { title: "Plan B" });
      const afterPlan = await stampOf(parent);
      expect(afterPlan).not.toBe(before);
      await write().patch(task, { status: "done" });
      await write().patch(run, { status: "completed" });
      await write().patch(users.one, { name: "Owner Renamed" });
      await write().patch(handoff, { title: "Implementation 2" });
      await write().patch(successor, { title: "Successor 2" });
      await settle();

      const [row] = await rowsOf({ db }, users.one, [String(parent)]);
      expect(row.byIds).toMatchObject({
        active_plan: { title: "Plan B" },
        active_task: { status: "done" },
        workflow_run_status: "completed",
        owner_name: "Owner Renamed",
        implementation_session: { title: "Implementation 2" },
        handed_off_to_details: { title: "Successor 2" },
      });
      await write().patch(parent, { inbox_dismissed_at: Date.now() });
      const [dismissed] = await rowsOf({ db }, users.one, [String(parent)]);
      expect(bodyOf(dismissed.byIds)).toEqual(bodyOf(dismissed.list));
      expect(dismissed.byIds.implementation_session).toEqual({
        _id: String(handoff),
        title: "Implementation 2",
      });
      const scoped = await actions(userScopeKey(users.one));
      const parentAction = scoped.find(
        (action) => action.entity_id === String(parent),
      );
      expect(parentAction?.patch?.joins_changed_at).toBe(await stampOf(parent));
    });
  });

  test("a write that leaves the join unchanged stamps nothing", async () => {
    await withSyncStore(async ({ db, users, rowsFor }) => {
      const tdb = makeChangeTrackedDb(db, makeSyncAckCollector());
      const rows = rowsFor(tdb);
      const plan = await rows.plan(users.one, { title: "Same" });
      const conversation = await rows.conversation(users.one, {
        active_plan_id: plan,
      });
      await tdb.patch(plan, { title: "Same", description: "changed" } as any);
      expect((await db.get(conversation))?.joins_changed_at).toBeUndefined();
    });
  });

  test("when a joined owner has more than 100 conversations, the newest ones are stamped", async () => {
    await withSyncStore(async ({ db, users, rowsFor }) => {
      const tdb = makeChangeTrackedDb(db, makeSyncAckCollector());
      const rows = rowsFor(tdb);
      const ids: Id<"conversations">[] = [];
      for (let i = 0; i < 105; i++) {
        ids.push(
          await rows.conversation(users.two, {
            owner_user_id: users.one,
            updated_at: 1000 + i,
            started_at: 1000 + i,
          }),
        );
      }
      await makeChangeTrackedDb(db, makeSyncAckCollector()).patch(users.one, {
        name: "Renamed Owner",
      });
      expect((await db.get(ids[104]!))?.joins_changed_at).toBeDefined();
      expect((await db.get(ids[0]!))?.joins_changed_at).toBeUndefined();
    });
  });
});

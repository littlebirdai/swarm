import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { readScopeSnapshot } from "./lib/scope-snapshot.reads";
import { enrichScopeDocs } from "./docs";
import { enrichTasks } from "./lib/taskEnrich";
import { heldKeysFor } from "./lib/accessKeys";
import { request, scopeOf, seed } from "../test-helpers/interest-scope.testkit";

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

async function walk(f: Awaited<ReturnType<typeof seed>>, scope: string) {
  return f.t.run(async (ctx) => {
    let roleLookups = 0;
    const db = {
      ...ctx.db,
      normalizeId: (table: any, id: string) => {
        if (table === "org_roles") roleLookups++;
        return ctx.db.normalizeId(table, id);
      },
    } as typeof ctx.db;
    const snapshotCtx = {
      ...ctx,
      db,
      auth: {
        getUserIdentity: async () => ({ subject: `${f.owner}|session` }),
      },
    } as any;
    const replies: any[] = [];
    let after: unknown = null;
    for (let i = 0; i < 50; i++) {
      const reply: any = await readScopeSnapshot(snapshotCtx, {
        ...request(scope),
        after,
      });
      if (reply.status !== "ok") throw new Error("Expected snapshot");
      replies.push(reply);
      if (reply.done) break;
      after = reply.next;
    }
    const heldKeys = new Set(await heldKeysFor(ctx, f.owner));
    const rowsOf = (table: string) =>
      replies.flatMap((reply) =>
        reply.pages
          .filter((page: any) => page.table === table)
          .flatMap((page: any) => page.rows),
      );
    const perRow = async (table: string) => {
      const expected = [];
      for (const row of rowsOf(table)) {
        const raw = await ctx.db.get(row._id);
        expected.push(
          table === "tasks"
            ? (
                await enrichTasks(ctx, f.owner, [{ ...raw }], {
                  includeComments: false,
                  heldKeys,
                })
              )[0]
            : (await enrichScopeDocs(ctx, f.owner, [{ ...raw }], heldKeys))[0],
        );
      }
      return expected;
    };
    return {
      replies,
      roleLookups,
      tasks: rowsOf("tasks"),
      docs: rowsOf("docs"),
      plans: rowsOf("plans"),
      perRowTasks: await perRow("tasks"),
      perRowDocs: await perRow("docs"),
    };
  });
}

test("batched enrichment returns the per-row rows, in order, once each, across pages", async () => {
  const f = await seed();
  const walked = await walk(f, scopeOf(f));
  expect(walked.tasks.map((row: any) => row._id)).toEqual([
    ...f.tasks,
    f.teammateTask,
  ]);
  expect(walked.docs.map((row: any) => row._id)).toEqual(f.docs);
  expect(walked.plans.map((row: any) => row._id)).toEqual(f.plans);
  expect(walked.tasks).toEqual(walked.perRowTasks);
  expect(walked.docs).toEqual(walked.perRowDocs);
  for (const reply of walked.replies)
    for (const page of reply.pages)
      expect(page.rows.length).toBeLessThanOrEqual(
        page.table === "docs" ? 12 : page.table === "plans" ? 25 : 100,
      );
});

test("task enrichment runs once per chunk, not once per row", async () => {
  const f = await seed();
  const walked = await walk(f, scopeOf(f));
  expect(walked.tasks).toHaveLength(7);
  expect(walked.roleLookups).toBeLessThanOrEqual(3);
});

test("a scan limit hit inside task enrichment emits no task with a dropped plan and resumes at the batch start", async () => {
  const f = await seed();
  const big = (mib: number) => "x".repeat(Math.round(mib * 1024 * 1024));
  const plan = f.plans[0];
  await f.t.run(async ({ db }) => {
    await db.patch(plan, { description: big(0.9) });
    await db.patch(f.tasks[0], { description: big(3.6) });
    await db.patch(f.tasks[1], { plan_id: plan });
    await db.patch(f.tasks[2], { plan_id: plan });
    await db.patch(f.tasks[3], { description: big(3.6) });
    await db.patch(f.tasks[4], { description: big(3.6) });
  });
  const walked = await walk(f, scopeOf(f));
  const firstTasks = walked.replies[0].pages
    .filter((page: any) => page.table === "tasks")
    .flatMap((page: any) => page.rows.map((row: any) => row._id));
  expect(firstTasks).toEqual([f.tasks[0]]);
  expect(walked.tasks.map((row: any) => row._id)).toEqual([
    ...f.tasks,
    f.teammateTask,
  ]);
  const planned = walked.tasks.filter(
    (row: any) => row._id === f.tasks[1] || row._id === f.tasks[2],
  );
  expect(planned).toHaveLength(2);
  for (const row of planned) expect(row.plan?._id).toBe(plan);
});

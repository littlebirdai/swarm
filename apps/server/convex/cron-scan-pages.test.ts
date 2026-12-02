import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { scheduledJobs, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import { internal } from "./_generated/api";
import {
  STUCK_MESSAGE_PAGES_PER_RUN,
  STUCK_MESSAGES_PER_PAGE,
} from "./pendingMessages";

const NOW = Date.UTC(2026, 10, 26);

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

test("the daemon health scan resumes until every offline daemon has one alert", async () => {
  const t = serverTest({ documentsRead: 140 });
  const offline = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "daemon-health-pages");
    const offline = [];
    for (let i = 0; i < 129; i++) {
      offline.push(await rows.user({ last_heartbeat: NOW - 600_001 - i }));
      await rows.user({ last_heartbeat: NOW - i });
    }
    return offline;
  });

  const first = await t.mutation(internal.daemonLogs.checkDaemonHealth, {});
  expect(first).toEqual({ checked: 64, alertsCreated: 64 });
  const [next] = await scheduledJobs(t, internal.cronSweep.continuePage);
  expect(structuredClone(next.args[0].page)).toMatchObject({
    job: "health",
    startedAt: NOW,
    token: 1,
    cursor: expect.any(String),
  });
  await t.mutation(internal.daemonLogs.checkDaemonHealth, {});
  const stale = await t.mutation(internal.daemonLogs.checkDaemonHealth, {
    now: NOW,
    cursor: next.args[0].page.cursor,
    token: 1,
  });
  expect(stale).toEqual({ checked: 0, alertsCreated: 0 });
  await t.finishAllScheduledFunctions(() => jest.runAllTimers());

  const recipients = await t.run(async ({ db }) =>
    (await db.query("daemon_logs").collect()).map((row) => row.user_id),
  );
  expect(recipients.sort()).toEqual(offline.sort());
});

test("the lease reclaim cursor reaches later expired tasks without scanning future leases", async () => {
  const t = serverTest({ documentsRead: 96 });
  const tasks = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "task-reclaim-pages");
    const owner = await rows.user();
    const task = async (lease_until: number) => {
      const id = await db.insert("agent_tasks", {
        user_id: owner,
        title: "Sweep lease",
        prompt: "Run",
        schedule_type: "once",
        mode: "apply",
        status: "running",
        run_at: NOW - 60_000,
        run_count: 0,
        retry_count: 0,
        created_at: NOW - 60_000,
      });
      await db.insert("claims", {
        kind: "trigger",
        agent_task_id: id,
        daemon: "sweep-daemon",
        token: 1,
        granted_at: NOW - 60_000,
        lease_until,
      });
      return id;
    };
    const expired = [];
    for (let i = 0; i < 37; i++) expired.push(await task(NOW - 1));
    for (let i = 0; i < 110; i++)
      await rows.conversation(owner, { agent_task_id: expired[0] });
    const future = [];
    for (let i = 0; i < 110; i++) future.push(await task(NOW + 1));
    return { expired, lastFuture: future.at(-1)! };
  });

  expect(await t.mutation(internal.agentTasks.reclaimStaleTasks, {})).toBe(16);
  const [next] = await scheduledJobs(t, internal.cronSweep.continuePage);
  expect(structuredClone(next.args[0].page)).toMatchObject({
    job: "reclaim",
    startedAt: NOW,
    token: 1,
    cursor: expect.any(String),
  });
  await t.mutation(internal.agentTasks.reclaimStaleTasks, {});
  expect(
    await t.mutation(internal.agentTasks.reclaimStaleTasks, {
      through: NOW,
      cursor: next.args[0].page.cursor,
      token: 1,
    }),
  ).toBe(0);
  await t.finishAllScheduledFunctions(() => jest.runAllTimers());

  await t.run(async ({ db }) => {
    for (const id of tasks.expired)
      expect(await db.get(id)).toMatchObject({ status: "scheduled" });
    expect(await db.get(tasks.lastFuture)).toMatchObject({ status: "running" });
  });
});

test("activity rollup reaches every eligible account without loading dormant users", async () => {
  const t = serverTest({ documentsRead: 80 });
  const day = 86_400_000;
  const eligible = await t.run(async ({ db }) => {
    jest.setSystemTime(NOW - 7 * day);
    const old = fixtureRows(db, "activity-cron-old");
    const ids = [];
    for (let i = 0; i < 110; i++) await old.user();
    for (let i = 0; i < 34; i++)
      ids.push(await old.user({ daemon_last_seen: NOW - i }));
    jest.setSystemTime(NOW - day);
    const fresh = fixtureRows(db, "activity-cron-new");
    ids.push(await fresh.user(), await fresh.user({ daemon_last_seen: NOW }));
    for (const id of ids)
      await fresh.conversation(id, {
        started_at: NOW - day,
        updated_at: NOW - day + 3_600_000,
        message_count: 1,
      });
    return ids;
  });

  jest.setSystemTime(NOW);
  expect(await t.action(internal.activityDays.sweep, { days: 2 })).toEqual({
    users: 32,
    rolled: 32,
    failed: 0,
  });
  const [next] = await scheduledJobs(t, internal.cronSweep.continuePage);
  expect(structuredClone(next.args[0].page)).toMatchObject({
    job: "activity",
    startedAt: NOW,
    token: 1,
    phase: "seen",
    cursor: expect.any(String),
  });
  jest.setSystemTime(NOW + 50_000);
  await t.run(async ({ db }) => {
    for (const id of eligible.slice(0, 34))
      await db.patch(id, { daemon_last_seen: Date.now() });
  });
  const { cursor, startedAt, days, token } = next.args[0].page;
  expect(
    await t.action(internal.activityDays.sweep, {
      cursor,
      startedAt,
      days,
      token,
      phase: "seen",
    }),
  ).toEqual({
    users: 0,
    rolled: 0,
    failed: 0,
  });
  const tail = (await scheduledJobs(t, internal.cronSweep.continuePage)).find(
    (job) => job.args[0].page.phase === "tail",
  );
  expect(tail).toBeDefined();
  const {
    phase: tailPhase,
    cursor: tailCursor,
    tailEnd,
    tailPagesRemaining,
  } = tail!.args[0].page;
  expect(
    await t.action(internal.activityDays.sweep, {
      startedAt,
      days,
      token,
      phase: tailPhase,
      cursor: tailCursor,
      tailEnd,
      tailPagesRemaining,
    }),
  ).toEqual({
    users: 2,
    rolled: 2,
    failed: 0,
  });
  await t.finishAllScheduledFunctions(() => jest.runAllTimers());
  const accounts = await t.run(async ({ db }) =>
    (await db.query("user_activity_daily").collect()).map(
      ({ user_id }) => user_id,
    ),
  );
  expect(accounts.sort()).toEqual(eligible.toSorted());
  await t.action(internal.activityDays.sweep, { days: 2 });
  expect(
    await t.action(internal.activityDays.sweep, {
      cursor,
      startedAt,
      days,
      token,
      phase: "seen",
    }),
  ).toEqual({
    users: 0,
    rolled: 0,
    failed: 0,
  });
  await t.finishAllScheduledFunctions(() => jest.runAllTimers());
});

test.each([65, 161])(
  "the activity tail reaches the created phase with %i active accounts",
  async (count) => {
    const t = serverTest({ documentsRead: 80 });
    const day = 86_400_000;
    const { users, recent } = await t.run(async ({ db }) => {
      jest.setSystemTime(NOW - 7 * day);
      const old = fixtureRows(db, "activity-tail-paid");
      const users = [];
      for (let i = 0; i < count; i++)
        users.push(await old.user({ daemon_last_seen: NOW + i + 1 }));
      jest.setSystemTime(NOW - day);
      const fresh = fixtureRows(db, "activity-tail-fresh");
      const recent = await fresh.user();
      await fresh.conversation(recent, {
        started_at: NOW - day,
        updated_at: NOW - day + 1000,
      });
      return { users, recent };
    });
    const sweep = internal.activityDays.sweep;
    const continuation = internal.cronSweep.continuePage;
    jest.setSystemTime(NOW + 1000);
    await t.action(sweep, { days: 2, startedAt: NOW });
    if (count === 65) {
      const [first] = await scheduledJobs(t, continuation);
      const { job, ...page } = first.args[0].page;
      expect(await t.action(sweep, page)).toMatchObject({ rolled: 32 });
      jest.setSystemTime(NOW + 50_000);
      await t.run(async ({ db }) => {
        for (const id of users.slice(0, 64))
          await db.patch(id, { daemon_last_seen: Date.now() });
      });
    }
    await t.finishAllScheduledFunctions(() => jest.runAllTimers());
    const phases = (await scheduledJobs(t, continuation)).map(
      ({ args }) => args[0].page.phase,
    );
    expect(phases.filter((phase) => phase === "tail")).toHaveLength(
      count === 65 ? 2 : 4,
    );
    expect(phases).toContain("created");
    if (count === 65)
      expect(await t.run(({ db }) => db.get(users[33]))).not.toHaveProperty(
        "last_activity_rollup_run",
      );
    else
      expect(await t.run(({ db }) => db.get(users[128]))).not.toHaveProperty(
        "last_activity_rollup_run",
      );
    expect(await t.run(({ db }) => db.get(recent))).toMatchObject({
      last_activity_rollup_run: 1,
    });
  },
);

test("a failed activity day is retried without repeating that user's successful day", async () => {
  const t = serverTest({ documentsRead: 80 });
  const day = 86_400_000;
  const { user, excess } = await t.run(async ({ db }) => {
    jest.setSystemTime(NOW - 7 * day);
    const rows = fixtureRows(db, "activity-failed-day");
    const user = await rows.user({ daemon_last_seen: NOW });
    const sessionAt = (at: number) =>
      rows.conversation(user, { started_at: at, updated_at: at + 1000 });
    await sessionAt(NOW - day);
    const excess = [];
    for (let i = 0; i < 85; i++) excess.push(await sessionAt(NOW - 2 * day));
    return { user, excess };
  });
  jest.setSystemTime(NOW);
  const sweep = internal.activityDays.sweep;
  expect(await t.action(sweep, { days: 3 })).toEqual({
    users: 1,
    rolled: 1,
    failed: 1,
  });
  expect(await t.action(sweep, { days: 3, startedAt: NOW, token: 1 })).toEqual({
    users: 0,
    rolled: 0,
    failed: 0,
  });
  const jobs = await scheduledJobs(t, internal.activityDays.rollupDay);
  expect(jobs.map(({ args }) => args[0])).toEqual([
    { user_id: user, day_start: NOW - 2 * day, sweepToken: 1 },
  ]);
  await t.run(async ({ db }) => {
    for (const id of excess.slice(1, 20)) await db.delete(id);
  });
  await t.finishAllScheduledFunctions(() => jest.runAllTimers());
  expect(
    await t.run(async ({ db }) =>
      (await db.query("user_activity_daily").collect())
        .map(({ day_start }) => day_start)
        .sort(),
    ),
  ).toEqual([NOW - 2 * day, NOW - day]);
});

test("a backlog larger than a cron run resumes from its checkpoint and wakes the hosted turn once per run", async () => {
  const t = serverTest({});
  const now = Date.now();
  const firstRun = STUCK_MESSAGES_PER_PAGE * STUCK_MESSAGE_PAGES_PER_RUN;
  const conversation = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "pending-cron-checkpoint");
    const owner = await rows.user();
    const conversation = await rows.conversation(owner, {
      agent_type: "codecast",
    });
    for (let i = 0; i < firstRun + 3; i++)
      await db.insert("pending_messages", {
        conversation_id: conversation,
        from_user_id: owner,
        status: "pending",
        created_at: now - 40 * 60_000 + i,
        content: "Waiting for a turn",
        retry_count: 0,
      });
    return conversation;
  });
  const wakes = async () =>
    (await scheduledJobs(t, internal.assistant.entry.wake)).map(
      (job) => job.args[0].conversation_id,
    );
  try {
    await t.action(internal.pendingMessages.retryStuckMessages, {});
    expect(await wakes()).toEqual([conversation]);
    expect(
      await t.run(({ db }) => db.query("pending_message_sweep_state").first()),
    ).toMatchObject({
      cursor: { through: now, createdAt: now - 40 * 60_000 + firstRun - 1 },
    });
    jest.setSystemTime(now + 60_000);
    await t.action(internal.pendingMessages.retryStuckMessages, {});
    expect(await wakes()).toEqual([conversation, conversation]);
    expect(
      await t.run(({ db }) => db.query("pending_message_sweep_state").first()),
    ).toMatchObject({ cursor: null });
  } finally {
    jest.setSystemTime(now);
  }
});

test("a failed sweep page records its cursor and schedules one retry", async () => {
  const t = serverTest({});
  const token = await t.mutation(internal.cronSweep.begin, { job: "health" });
  const page = {
    job: "health",
    startedAt: NOW,
    token: token!,
    cursor: "invalid JSON cursor",
  } as const;
  await t.action(internal.cronSweep.continuePage, { page });
  const failure = () =>
    t.run(({ db }) =>
      db
        .query("system_config")
        .withIndex("by_key", (q) => q.eq("key", "cron_sweep_failure:health"))
        .unique(),
    );
  expect(JSON.parse((await failure())!.value)).toMatchObject({
    page,
    retried: false,
  });
  const [retry] = await scheduledJobs(t, internal.cronSweep.continuePage);
  expect(retry.args[0]).toEqual({ page, retried: true });
  await t.finishAllScheduledFunctions(() => jest.runAllTimers());
  expect(JSON.parse((await failure())!.value)).toMatchObject({
    page,
    retried: true,
  });
  expect(await scheduledJobs(t, internal.cronSweep.continuePage)).toHaveLength(
    1,
  );
});

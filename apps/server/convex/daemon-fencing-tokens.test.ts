import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import { api } from "./_generated/api";

const NOW = 1_800_000_000_000;
const API_TOKEN = "trigger-fencing-token-test";
const DAEMON = "daemon-laptop";

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
});

afterEach(() => {
  jest.useRealTimers();
});

async function setupScheduledTask() {
  const t = serverTest();
  const taskId = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "trigger-fencing-token");
    const user = await rows.user();
    await rows.token(user, API_TOKEN);
    return db.insert("agent_tasks", {
      user_id: user,
      title: "Fenced trigger",
      prompt: "Check status",
      schedule_type: "recurring",
      interval_ms: 3_600_000,
      mode: "apply",
      status: "scheduled",
      run_at: NOW - 1_000,
      run_count: 0,
      retry_count: 0,
      created_at: NOW - 10_000,
    });
  });
  return { t, taskId };
}

describe("agentTasks claim and lease renewal fencing tokens", () => {
  test("claimTask returns lease_token on fresh claim and on unanswered retry", async () => {
    const { t, taskId } = await setupScheduledTask();
    const first = await t.mutation(api.agentTasks.claimTask, {
      api_token: API_TOKEN,
      task_id: taskId,
      daemon_id: DAEMON,
    });
    expect(first).not.toBeNull();
    expect(typeof first?.lease_token).toBe("number");
    const grantedToken = first!.lease_token!;

    jest.setSystemTime(NOW + 5_000);
    const retry = await t.mutation(api.agentTasks.claimTask, {
      api_token: API_TOKEN,
      task_id: taskId,
      daemon_id: DAEMON,
    });
    expect(retry?.lease_token).toBe(grantedToken);

    expect(
      await t.mutation(api.agentTasks.renewLease, {
        api_token: API_TOKEN,
        task_id: taskId,
        daemon_id: DAEMON,
        token: grantedToken,
      }),
    ).toBe(true);

    expect(
      await t.mutation(api.agentTasks.renewLease, {
        api_token: API_TOKEN,
        task_id: taskId,
        daemon_id: DAEMON,
        token: grantedToken - 1,
      }),
    ).toBe(false);
  });
});

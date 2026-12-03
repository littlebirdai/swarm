import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { TaskScheduler, triggerLeaseToken } from "./taskScheduler.js";
import { SyncService } from "./syncService.js";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lease-token-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function scheduler(renewals: Array<[string, string, number | undefined]>): any {
  const syncService = {
    renewTaskLease: async (
      taskId: string,
      daemonId: string,
      token?: number,
    ) => {
      renewals.push([taskId, daemonId, token]);
      return true;
    },
    completeTaskRun: async () => true,
    failTaskRun: async () => true,
  };
  return new TaskScheduler({
    syncService: syncService as any,
    config: {},
    log: () => {},
    runsFile: path.join(dir, "trigger-runs.json"),
  });
}

describe("trigger lease fencing token", () => {
  it("reads the token the claim granted and nothing else", () => {
    expect(triggerLeaseToken({ _id: "t1", lease_token: 7 })).toBe(7);
    expect(triggerLeaseToken({ _id: "t1" })).toBeUndefined();
    expect(triggerLeaseToken({ lease_token: "7" })).toBeUndefined();
    expect(triggerLeaseToken(null)).toBeUndefined();
  });

  it("renews with the token of the run it holds, across a restart, until the run ends", async () => {
    const tmux = await import("./tmux.js");
    const probe = spyOn(tmux, "tmuxRunAsync").mockResolvedValue({
      status: 0,
      stdout: "",
      stderr: "",
    } as any);
    const first = scheduler([]);
    first.track({
      taskId: "t1",
      tmuxSession: "ct-claude-abc123",
      startedAt: Date.now(),
      maxRuntimeMs: 600_000,
      leaseToken: 7,
    });
    first.stop();

    const renewals: Array<[string, string, number | undefined]> = [];
    const second = scheduler(renewals);
    second.start();
    try {
      await second.heartbeat("t1");
      expect(renewals).toEqual([["t1", second.daemonId, 7]]);

      second.cleanupTask("t1");
      await second.heartbeat("t1");
      expect(renewals.length).toBe(1);
    } finally {
      probe.mockRestore();
      second.stop();
    }
  });

  it("sends the token to agentTasks:renewLease", async () => {
    const sync = new SyncService({
      convexUrl: "http://localhost:0",
      userId: "u",
      authToken: "t",
    });
    const calls: Array<[string, Record<string, unknown>]> = [];
    (sync as any).mutate = async (
      name: string,
      args: Record<string, unknown>,
    ) => {
      calls.push([name, args]);
      return true;
    };
    expect(await sync.renewTaskLease("t1", "d1", 7)).toBe(true);
    expect(calls).toEqual([
      [
        "agentTasks:renewLease",
        { api_token: "t", task_id: "t1", daemon_id: "d1", token: 7 },
      ],
    ]);
  });
});

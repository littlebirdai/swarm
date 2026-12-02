import { describe, expect, test } from "bun:test";
import { SyncService } from "./syncService.js";

function createSyncWithCapturedMutations(
  results: Record<string, unknown> = {},
) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const sync = new SyncService({
    convexUrl: "http://localhost:0",
    userId: "u",
    authToken: "token",
  });
  (sync as any).client = {
    mutation: async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      return results[name];
    },
  };
  return { sync, calls };
}

describe("SyncService managed-session cleanup", () => {
  test("unregisters the exact failed backend before an error is reported", async () => {
    const { sync, calls } = createSyncWithCapturedMutations({
      "managedSessions:unregisterManagedSession": { found: true },
    });

    await expect(sync.unregisterManagedSession("session-old")).resolves.toEqual(
      { found: true },
    );
    expect(calls).toEqual([
      {
        name: "managedSessions:unregisterManagedSession",
        args: { session_id: "session-old", api_token: "token" },
      },
    ]);
  });
});

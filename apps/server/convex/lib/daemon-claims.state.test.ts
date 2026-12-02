import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { serverTest } from "../../test-helpers/database.testkit";
import { fixtureRows } from "../../test-helpers/rows.testkit";
import type { Doc, Id } from "../_generated/dataModel";
import {
  COMMAND_CLAIM_RETENTION_MS,
  COMMAND_LEASE_MS,
  PRUNE_DAEMON_LEASES_BATCH,
  TRIGGER_LEASE_MS,
  claimCommand,
  commandClaimOf,
  commandClaims,
  decideCommandClaim,
  endTriggerLease,
  findTriggerClaim,
  grantTriggerLease,
  heldTriggerLease,
  isUnansweredTriggerClaim,
  pruneDaemonClaims,
  pruneDaemonLeaseBatch,
  releaseCommandLease,
  releaseTriggerLease,
  renewTriggerLease,
} from "./daemon-claims.state";

const start = 1_800_000_000_000;
const MAC = "device-mac";
const LINUX = "device-linux";

function advance(ms: number) {
  setSystemTime(new Date(start + ms));
}

beforeEach(() => advance(0));
afterEach(() => setSystemTime());

async function setup() {
  const t = serverTest();
  const ids = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "daemon-claims");
    const user = await rows.user();
    const trigger = await db.insert("agent_tasks", {
      user_id: user,
      title: "Nightly",
      prompt: "Run",
      schedule_type: "recurring",
      interval_ms: 3_600_000,
      mode: "apply",
      status: "running",
      run_count: 0,
      retry_count: 0,
      created_at: start,
    });
    const command = (name: Doc<"daemon_commands">["command"]) =>
      db.insert("daemon_commands", {
        user_id: user,
        command: name,
        created_at: start,
      });
    return {
      trigger,
      broadcast: await command("kill_session"),
      workflow: await command("run_workflow"),
      moveFiles: await command("move_files"),
    };
  });
  return { t, ...ids };
}

type World = Awaited<ReturnType<typeof setup>>;

function claimOn(
  w: World,
  id: Id<"daemon_commands">,
  bootId: string,
  deviceId?: string,
) {
  return w.t.run(async ({ db }) => {
    const command = (await db.get(id)) as Doc<"daemon_commands">;
    return claimCommand(db, command, { bootId, deviceId }, Date.now());
  });
}

test("trigger tokens rise across grant, expiry and reclaim", async () => {
  const w = await setup();
  const first = await w.t.run(({ db }) =>
    grantTriggerLease(db, w.trigger, "daemon-a", Date.now()),
  );
  advance(TRIGGER_LEASE_MS + 1);
  await w.t.run(({ db }) => endTriggerLease(db, w.trigger));
  const second = await w.t.run(({ db }) =>
    grantTriggerLease(db, w.trigger, "daemon-b", Date.now()),
  );
  expect(second.token).toBeGreaterThan(first.token);
  advance(TRIGGER_LEASE_MS + 2);
  const third = await w.t.run(({ db }) =>
    grantTriggerLease(db, w.trigger, "daemon-b", Date.now()),
  );
  expect(third.token).toBeGreaterThan(second.token);
});

test("a trigger holder that lost its lease cannot renew or release it", async () => {
  const w = await setup();
  const old = await w.t.run(({ db }) =>
    grantTriggerLease(db, w.trigger, "daemon-a", Date.now()),
  );
  await w.t.run(({ db }) => endTriggerLease(db, w.trigger));
  const fresh = await w.t.run(({ db }) =>
    grantTriggerLease(db, w.trigger, "daemon-a", Date.now()),
  );
  expect(
    await w.t.run(({ db }) =>
      renewTriggerLease(db, w.trigger, "daemon-a", old.token, Date.now()),
    ),
  ).toEqual({ status: "stale_token" });
  expect(
    await w.t.run(({ db }) =>
      releaseTriggerLease(db, w.trigger, "daemon-a", old.token),
    ),
  ).toEqual({ status: "stale_token" });
  expect(
    await w.t.run(({ db }) =>
      releaseTriggerLease(db, w.trigger, "daemon-b", fresh.token),
    ),
  ).toEqual({ status: "wrong_holder" });
  advance(60_000);
  expect(
    await w.t.run(({ db }) =>
      renewTriggerLease(db, w.trigger, "daemon-a", fresh.token, Date.now()),
    ),
  ).toMatchObject({
    status: "held",
    token: fresh.token,
    leaseUntil: start + 60_000 + TRIGGER_LEASE_MS,
  });
  expect(
    await w.t.run(({ db }) =>
      releaseTriggerLease(db, w.trigger, "daemon-a", fresh.token),
    ),
  ).toEqual({ status: "cleared", token: fresh.token });
  expect(
    await w.t.run(({ db }) => heldTriggerLease(db, w.trigger, "daemon-a")),
  ).toBeNull();
});

test("the holder retrying inside its first lease sees the same firing", async () => {
  const w = await setup();
  const granted = await w.t.run(({ db }) =>
    grantTriggerLease(db, w.trigger, "daemon-a", Date.now()),
  );
  advance(TRIGGER_LEASE_MS - 1);
  const held = await w.t.run(({ db }) =>
    heldTriggerLease(db, w.trigger, "daemon-a"),
  );
  expect(held?.token).toBe(granted.token);
  expect(isUnansweredTriggerClaim(held, Date.now())).toBe(true);
  expect(
    isUnansweredTriggerClaim(
      await w.t.run(({ db }) => heldTriggerLease(db, w.trigger, "daemon-b")),
      Date.now(),
    ),
  ).toBe(false);
  advance(TRIGGER_LEASE_MS);
  expect(isUnansweredTriggerClaim(held, Date.now())).toBe(false);
});

test("broadcast command leases contend only on one device", async () => {
  const w = await setup();
  const mac = await claimOn(w, w.broadcast, "boot-a", MAC);
  expect(mac.status).toBe("held");
  expect(await claimOn(w, w.broadcast, "boot-b", MAC)).toEqual({
    status: "held_by_other",
  });
  advance(1_000);
  expect((await claimOn(w, w.broadcast, "boot-c", LINUX)).status).toBe("held");
  expect(await claimOn(w, w.broadcast, "boot-d")).toEqual({
    status: "held_by_other",
  });
  expect(
    await w.t.run(
      async ({ db }) => (await commandClaims(db, w.broadcast)).length,
    ),
  ).toBe(2);
  expect(await w.t.run(({ db }) => commandClaimOf(db, w.broadcast))).toEqual({
    claimedAt: start,
    device: MAC,
  });
});

test("exclusive commands allow one holder across devices", async () => {
  const w = await setup();
  for (const id of [w.workflow, w.moveFiles]) {
    expect((await claimOn(w, id, "boot-a", MAC)).status).toBe("held");
    expect(await claimOn(w, id, "boot-b", LINUX)).toEqual({
      status: "held_by_other",
    });
  }
  advance(COMMAND_LEASE_MS);
  expect((await claimOn(w, w.workflow, "boot-b", LINUX)).status).toBe("held");
  expect(await claimOn(w, w.moveFiles, "boot-b", LINUX)).toEqual({
    status: "held_by_other",
  });
});

test("a command holder keeps its token on retry and loses it to a takeover", async () => {
  const w = await setup();
  const first = await claimOn(w, w.broadcast, "boot-a", MAC);
  advance(1_000);
  expect(await claimOn(w, w.broadcast, "boot-a", MAC)).toMatchObject({
    status: "held",
    token: "token" in first ? first.token : -1,
    grantedAt: start,
  });
  advance(1_000 + COMMAND_LEASE_MS);
  const taken = await claimOn(w, w.broadcast, "boot-b", MAC);
  if (first.status !== "held" || taken.status !== "held")
    throw new Error("expected both grants");
  expect(taken.token).toBeGreaterThan(first.token);
  expect(
    await w.t.run(async ({ db }) =>
      releaseCommandLease(
        db,
        (await db.get(w.broadcast)) as Doc<"daemon_commands">,
        "boot-a",
        first.token,
        Date.now(),
      ),
    ),
  ).toEqual({ status: "free" });
});

test("an executed command is closed whatever its claims say", () => {
  const command = {
    _id: "command" as Id<"daemon_commands">,
    command: "kill_session" as const,
    executed_at: start,
  };
  expect(
    decideCommandClaim(command, [], { bootId: "boot-a", deviceId: MAC }, start),
  ).toBe("already_executed");
});

test("pruning retains trigger rows and respects command retention after release", async () => {
  const w = await setup();
  const first = await w.t.run(({ db }) =>
    grantTriggerLease(db, w.trigger, "daemon-a", Date.now()),
  );
  await w.t.run(({ db }) => endTriggerLease(db, w.trigger));
  const releasedCmd = await claimOn(w, w.broadcast, "boot-a", MAC);
  if (releasedCmd.status !== "held") throw new Error("expected grant");
  await w.t.run(async ({ db }) =>
    releaseCommandLease(
      db,
      (await db.get(w.broadcast)) as Doc<"daemon_commands">,
      "boot-a",
      releasedCmd.token,
      Date.now(),
    ),
  );
  expect(await w.t.run(({ db }) => pruneDaemonClaims(db, Date.now(), 10))).toBe(
    0,
  );
  const sameMs = await w.t.run(({ db }) =>
    grantTriggerLease(db, w.trigger, "daemon-b", Date.now()),
  );
  expect(sameMs.token).toBeGreaterThan(first.token);
  const reClaimed = await claimOn(w, w.broadcast, "boot-b", MAC);
  if (reClaimed.status !== "held") throw new Error("expected grant");
  expect(reClaimed.token).toBeGreaterThan(releasedCmd.token);
  advance(COMMAND_LEASE_MS + COMMAND_CLAIM_RETENTION_MS + 1);
  await claimOn(w, w.workflow, "boot-a", MAC);
  expect(await w.t.run(({ db }) => pruneDaemonClaims(db, Date.now(), 10))).toBe(
    1,
  );
  expect(
    await w.t.run(async ({ db }) => ({
      trigger: await findTriggerClaim(db, w.trigger),
      broadcast: await commandClaims(db, w.broadcast),
      workflow: await commandClaims(db, w.workflow),
    })),
  ).toMatchObject({
    trigger: { kind: "trigger" },
    broadcast: [],
    workflow: [{}],
  });
});

test("empty-string deviceId fails closed and commandClaimOf prefers a post-expiry takeover", async () => {
  const w = await setup();
  const held = await claimOn(w, w.broadcast, "boot-a", MAC);
  expect(held.status).toBe("held");
  expect(await claimOn(w, w.broadcast, "boot-b", "")).toEqual({
    status: "held_by_other",
  });
  advance(COMMAND_LEASE_MS + 1);
  const deviceless = await claimOn(w, w.workflow, "boot-old", "");
  expect(deviceless.status).toBe("held");
  expect(await w.t.run(({ db }) => commandClaimOf(db, w.workflow))).toEqual({
    claimedAt: start + COMMAND_LEASE_MS + 1,
    device: undefined,
  });
  advance(2 * COMMAND_LEASE_MS + 2);
  const takeover = await claimOn(w, w.broadcast, "boot-old", "");
  expect(takeover.status).toBe("held");
  advance(3 * COMMAND_LEASE_MS + 3);
  const deviceClaim = await claimOn(w, w.broadcast, "boot-mac", MAC);
  expect(deviceClaim.status).toBe("held");
  expect(await w.t.run(({ db }) => commandClaimOf(db, w.broadcast))).toEqual({
    claimedAt: start + 3 * COMMAND_LEASE_MS + 3,
    device: MAC,
  });
});

test("pruneDaemonLeaseBatch reschedules on a full batch and stops when superseded", async () => {
  const w = await setup();
  await w.t.run(async ({ db }) => {
    for (let i = 0; i < PRUNE_DAEMON_LEASES_BATCH + 2; i++) {
      await db.insert("claims", {
        kind: "command",
        command_id: w.broadcast,
        scope: `device:d${i}`,
        daemon: `boot-${i}`,
        token: i + 1,
        granted_at: start,
        lease_until: start + COMMAND_LEASE_MS,
      });
    }
  });
  advance(COMMAND_LEASE_MS + COMMAND_CLAIM_RETENTION_MS + 1);
  const scheduled: Array<unknown> = [];
  const next = "internal:agentTasks:pruneDaemonLeases" as any;
  const runBatch = (token: number) =>
    w.t.run(({ db }) =>
      pruneDaemonLeaseBatch(
        {
          db,
          scheduler: {
            runAfter: async (_ms: number, _fn: unknown, args: unknown) => {
              scheduled.push(args);
            },
          } as any,
        },
        next,
        token,
        Date.now(),
      ),
    );
  await w.t.run(({ db }) =>
    db.insert("system_config", {
      key: "cron_sweep:reclaim",
      value: "7",
      updated_at: Date.now(),
    }),
  );
  expect(await runBatch(7)).toBe(PRUNE_DAEMON_LEASES_BATCH);
  expect(scheduled).toEqual([{ token: 7 }]);
  expect(await runBatch(6)).toBe(0);
  expect(await runBatch(7)).toBe(2);
  expect(scheduled).toEqual([{ token: 7 }]);
});

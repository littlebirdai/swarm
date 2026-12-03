import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import fs from "fs";
import path from "path";
import { serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import { api } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { COMMAND_LEASE_MS } from "./lib/daemon-claims.state";

const NOW = 1_700_000_000_000;
const TOKEN = "daemon-command-claim-token";
const MAC = "device-mac";
const LINUX = "device-linux";

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
});
afterEach(() => jest.useRealTimers());

async function world(
  command: Doc<"daemon_commands">["command"] = "kill_session",
) {
  const t = serverTest();
  const id = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, `daemon-command-claim-${command}`);
    const user = await rows.user();
    await rows.token(user, TOKEN);
    return db.insert("daemon_commands", {
      user_id: user,
      command,
      created_at: NOW,
    });
  });
  const claim = (boot_id: string, device_id?: string, release?: boolean) =>
    t.mutation(api.users.claimDaemonCommand, {
      api_token: TOKEN,
      command_id: id,
      boot_id,
      ...(device_id !== undefined ? { device_id } : {}),
      ...(release ? { release } : {}),
    });
  const sees = async (boot_id?: string, device_id?: string) =>
    (
      await t.query(api.users.getMyPendingCommands, {
        api_token: TOKEN,
        ...(boot_id !== undefined ? { boot_id } : {}),
        ...(device_id !== undefined ? { device_id } : {}),
      })
    ).some((c: { id: Id<"daemon_commands"> }) => c.id === id);
  const claims = () =>
    t.run(({ db }) =>
      db
        .query("claims")
        .withIndex("by_command_scope", (q) => q.eq("command_id", id))
        .collect(),
    );
  return { t, id, claim, sees, claims };
}

describe("a broadcast command is leased per device", () => {
  test("two daemons on one device contend and the loser no longer sees it", async () => {
    const w = await world();
    expect(await w.claim("bootA", MAC)).toMatchObject({ claimed: true });
    expect(await w.claim("bootB", MAC)).toEqual({
      claimed: false,
      reason: "held_by_other",
    });
    expect(await w.sees("bootB", MAC)).toBe(false);
    expect(await w.sees("bootA", MAC)).toBe(true);
  });

  test("daemons on different devices each hold their own lease", async () => {
    const w = await world();
    expect(await w.claim("bootA", MAC)).toMatchObject({ claimed: true });
    expect(await w.claim("bootB", LINUX)).toMatchObject({ claimed: true });
    expect(await w.sees("bootB", LINUX)).toBe(true);
    expect(
      (await w.claims()).map((row) => [row.scope, row.daemon]).sort(),
    ).toEqual([
      [`device:${LINUX}`, "bootB"],
      [`device:${MAC}`, "bootA"],
    ]);
  });

  test("an unknown device on either side contends with every holder", async () => {
    const deviceless = await world();
    expect(await deviceless.claim("bootA")).toMatchObject({ claimed: true });
    expect(await deviceless.claim("bootB", LINUX)).toMatchObject({
      claimed: false,
      reason: "held_by_other",
    });
    const placed = await world();
    expect(await placed.claim("bootA", MAC)).toMatchObject({ claimed: true });
    expect(await placed.claim("bootB")).toMatchObject({
      claimed: false,
      reason: "held_by_other",
    });
  });

  test("a daemon that sends no boot id sees everything", async () => {
    const w = await world();
    await w.claim("bootA", MAC);
    expect(await w.sees(undefined, MAC)).toBe(true);
  });
});

describe("an exclusive command has one holder across devices", () => {
  test("run_workflow held on one machine is held on every machine until the lease lapses", async () => {
    const w = await world("run_workflow");
    const first = await w.claim("bootA", MAC);
    expect(first).toMatchObject({ claimed: true });
    expect(await w.claim("bootB", LINUX)).toEqual({
      claimed: false,
      reason: "held_by_other",
    });
    expect(await w.sees("bootB", LINUX)).toBe(false);
    jest.setSystemTime(NOW + COMMAND_LEASE_MS);
    const second = await w.claim("bootB", LINUX);
    expect(second).toMatchObject({ claimed: true });
    expect(second.token).toBeGreaterThan(Number(first.token));
    expect(await w.claims()).toHaveLength(1);
  });
});

describe("fencing", () => {
  test("the holder re-claiming inside its lease keeps its token", async () => {
    const w = await world();
    const first = await w.claim("bootA", MAC);
    jest.setSystemTime(NOW + 1_000);
    expect(await w.claim("bootA", MAC)).toEqual(first);
    expect((await w.claims())[0].lease_until).toBe(
      NOW + 1_000 + COMMAND_LEASE_MS,
    );
  });

  test("a lapsed holder that lost the lease cannot release it", async () => {
    const w = await world();
    const first = await w.claim("bootA", MAC);
    jest.setSystemTime(NOW + COMMAND_LEASE_MS);
    const second = await w.claim("bootB", MAC);
    expect(second.token).toBeGreaterThan(Number(first.token));
    expect(await w.claim("bootA", MAC, true)).toMatchObject({
      released: false,
      reason: "not_holder",
    });
    expect((await w.claims())[0].daemon).toBe("bootB");
  });

  test("a release frees the device and the next grant takes a higher token", async () => {
    const w = await world();
    const first = await w.claim("bootA", MAC);
    expect(await w.claim("bootA", MAC, true)).toEqual({
      claimed: false,
      released: true,
    });
    const second = await w.claim("bootB", MAC);
    expect(second.token).toBeGreaterThan(Number(first.token));
  });

  test("an executed command is closed to everyone", async () => {
    const w = await world();
    await w.claim("bootA", MAC);
    await w.t.run(({ db }) => db.patch(w.id, { executed_at: NOW }));
    for (const boot of ["bootA", "bootB"])
      expect(await w.claim(boot, MAC)).toEqual({
        claimed: false,
        reason: "already_executed",
      });
    expect(await w.claim("bootA", MAC, true)).toMatchObject({
      released: false,
    });
  });
});

// The route the daemon actually calls. A hand rolled httpAction here skipped
// the device binding check that cliRoute applies once for every CLI endpoint,
// so a token bound to one machine could claim a command while presenting
// another machine's device_id.
describe("the claim endpoint is a normal CLI route", () => {
  const http = fs.readFileSync(path.join(import.meta.dir, "http.ts"), "utf-8");

  test("it is registered through cliRoute, and forwards the device", () => {
    const at = http.search(/cliRoute\(\s*"\/cli\/command-claim"/);
    expect(at).toBeGreaterThan(-1);
    const block = http.slice(at, at + 600);
    expect(block).toContain("api.users.claimDaemonCommand");
    // The mutation takes the device as a real argument, so the edge must not
    // consume the field after the binding check.
    expect(block).toContain("{ forwardDeviceId: true }");
    expect(block).toContain(
      'token: typeof body.token === "number" ? body.token : undefined',
    );
  });

  test("the task lease renewal route forwards the fencing token", () => {
    const at = http.indexOf('path: "/cli/tasks/renew-lease"');
    expect(at).toBeGreaterThan(-1);
    const block = http.slice(at, at + 700);
    expect(block).toContain("api.agentTasks.renewLease");
    expect(block).toContain(
      'token: typeof body.token === "number" ? body.token : undefined',
    );
  });

  test("no hand rolled httpAction answers that path", () => {
    expect(http).not.toContain('path: "/cli/command-claim"');
  });
});

import { expect, test } from "bun:test";
import { serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import { makeLifecycleEventDb } from "./lifecycleEvents";
import {
  admitLiveOnDevice,
  insertAdmittedStartCommand,
} from "./lib/session-admission.state";
import type { MutationCtx } from "./_generated/server";

test("a grant is single-use and can route only its own conversation", async () => {
  const t = serverTest();
  await t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, "grant");
    const user = await rows.user();
    await rows.device(user, { device_id: "grant-device" });
    const conversation = await rows.conversation(user, {
      owner_device_id: "grant-device",
    });
    const other = await rows.conversation(user);
    const grant = await admitLiveOnDevice(
      ctx,
      { _id: conversation },
      { kind: "start" },
    );
    const command = {
      command: "start_session" as const,
      conversation_id: conversation,
      user_id: user,
      args: JSON.stringify({ conversation_id: conversation }),
      created_at: Date.now(),
    };
    expect(() =>
      insertAdmittedStartCommand(ctx, grant, {
        ...command,
        conversation_id: other,
      }),
    ).toThrow("belongs to another conversation");
    const id = await insertAdmittedStartCommand(ctx, grant, command);
    expect((await ctx.db.get(id))?.target_device_id).toBe("grant-device");
    expect(() => insertAdmittedStartCommand(ctx, grant, command)).toThrow(
      "already used",
    );
  });
});

test("the lifecycle wrapper refuses dynamic placement and un-close patches", async () => {
  const t = serverTest();
  await t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, "dynamic-write");
    const user = await rows.user();
    const at = Date.now();
    const root = await rows.conversation(user);
    const row = await rows.conversation(user, {
      parent_conversation_id: root,
      owner_device_id: "one",
      inbox_dismissed_at: at,
      inbox_closed_at: at,
    });
    const db: MutationCtx["db"] = makeLifecycleEventDb(ctx.db, ctx.db);
    const placement = Object.assign({}, { ["owner_device_id"]: "two" });
    const unclose = Object.assign({}, { ["inbox_closed_at"]: undefined });
    await expect(db.patch(row, placement)).rejects.toThrow(
      "bypassed session admission",
    );
    await expect(db.patch(row, unclose)).rejects.toThrow(
      "bypassed session admission",
    );
    expect(await ctx.db.get(row)).toMatchObject({
      owner_device_id: "one",
      inbox_closed_at: at,
    });
  });
});

test("unpark refuses on a machine occupied by two other accounts", async () => {
  const t = serverTest();
  await t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, "machine-unpark");
    const user = await rows.user();
    const seatA = await rows.user();
    const seatB = await rows.user();
    await rows.device(user, { device_id: "shared-physical-device" });
    for (const account of [seatA, seatB]) {
      await rows.conversation(account, {
        owner_device_id: "shared-physical-device",
      });
    }
    const parked = await rows.conversation(user, {
      owner_device_id: "shared-physical-device",
      cloud_placement: "pending",
    });
    expect((await ctx.db.get(parked))?.live_device_id).toBeUndefined();
    await expect(
      admitLiveOnDevice(
        ctx,
        { _id: parked },
        {
          kind: "unpark",
          patch: { cloud_placement: undefined },
        },
      ),
    ).rejects.toThrow("SESSION_NESTING_MACHINE_LIMIT");
    expect((await ctx.db.get(parked))?.cloud_placement).toBe("pending");
  });
});

test("only a root can move and it waits for every counted descendant to finish", async () => {
  const t = serverTest();
  await t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, "move-tree");
    const user = await rows.user();
    await rows.device(user, { device_id: "source" });
    await rows.device(user, { device_id: "destination" });
    const root = await rows.conversation(user, { owner_device_id: "source" });
    const middle = await rows.conversation(user, {
      parent_conversation_id: root,
      owner_device_id: "source",
      status: "completed",
    });
    const leaf = await rows.conversation(user, {
      parent_conversation_id: middle,
      owner_device_id: "source",
    });
    const db: MutationCtx["db"] = makeLifecycleEventDb(ctx.db, ctx.db);
    await expect(
      admitLiveOnDevice(
        { db },
        { _id: leaf },
        {
          kind: "move",
          target: "destination",
        },
      ),
    ).rejects.toThrow("SESSION_NESTING_NO_DEVICE");
    await expect(
      admitLiveOnDevice(
        { db },
        { _id: root },
        {
          kind: "move",
          target: "destination",
        },
      ),
    ).rejects.toThrow("SESSION_NESTING_TREE_BUSY");
    await db.patch(leaf, { status: "completed" });
    await admitLiveOnDevice(
      { db },
      { _id: root },
      { kind: "move", target: "destination" },
    );
    expect((await db.get(leaf))?.owner_device_id).toBe("source");
    await admitLiveOnDevice(
      { db },
      { _id: leaf },
      { kind: "revive", patch: { status: "active" } },
    );
    expect(await db.get(leaf)).toMatchObject({
      owner_device_id: "destination",
      live_device_id: "destination",
      nesting_live_root_id: root,
    });
  });
});

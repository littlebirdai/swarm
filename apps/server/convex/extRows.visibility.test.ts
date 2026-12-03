import { afterEach, describe, expect, jest, test } from "bun:test";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { hashToken } from "./apiTokens";
import { wireBytes } from "./lib/convex-wire.bytes";
import { SNAPSHOT_MAX_BYTES } from "./lib/scope-snapshot.budget";
import { asUser, type ServerTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import {
  EXT,
  seed,
  settle,
  actionsFor,
  range,
  actionOf,
} from "../test-helpers/ext-rows.testkit";

afterEach(() => {
  jest.useRealTimers();
});

async function teamConversation(
  t: ServerTest,
  owner: Id<"users">,
  team: Id<"teams">,
) {
  return t.run(async (ctx) =>
    fixtureRows(ctx.db, "ext-rows-visibility").conversation(owner, {
      team_id: team,
      is_private: false,
      team_visibility: "full",
    }),
  );
}

describe("a conversation's visibility moves its linked rows", () => {
  test("making the conversation private moves its notes to the owner's workspace, revokes them from the team, and the sweep proves no row is stale", async () => {
    const { t, target, owner, teammate, team } = await seed();
    const conversation = await teamConversation(t, owner, team);
    const note = await asUser(t, owner).mutation(api.extRows.createRow, {
      ...target,
      collection: "notes",
      title: "Note",
      fields: { text: "x" },
      conversation_id: conversation,
    });
    await settle(t);
    expect(actionOf(await range(t, teammate, `dir:${team}`), note.id)?.op).toBe(
      "upsert",
    );

    await asUser(t, owner).mutation(api.conversationPrivacy.setPrivacy, {
      conversation_id: conversation,
      is_private: true,
    });
    await settle(t);

    const moved = await t.run(async (ctx) => ctx.db.get(note.id));
    expect(moved?.workspace).toBe(`user:${owner}`);
    const actions = await actionsFor(t, String(note.id));
    expect(actions).toContainEqual(
      expect.objectContaining({ scope_key: `dir:${team}`, op: "delete" }),
    );
    expect(actionOf(await range(t, teammate, `dir:${team}`), note.id)?.op).toBe(
      "delete",
    );
    await expect(
      asUser(t, teammate).query(api.extRows.getRow, { id: note.id }),
    ).resolves.toBeNull();

    const clean = await t.mutation(internal.teamScopeSweep.sweepPage, {
      table: "ext_rows",
    });
    expect(clean).toMatchObject({ stale: 0, scanned: 1 });

    await t.run(async (ctx) =>
      ctx.db.patch(note.id, { workspace: target.workspace }),
    );
    const stale = await t.mutation(internal.teamScopeSweep.sweepPage, {
      table: "ext_rows",
      apply: true,
    });
    expect(stale.stale).toBe(1);
    expect(stale.findings[0]).toMatchObject({
      table: "ext_rows",
      stored: target.workspace,
      expected: `user:${owner}`,
    });
    expect((await t.run(async (ctx) => ctx.db.get(note.id)))?.workspace).toBe(
      `user:${owner}`,
    );
  });
});

describe("the bounded scope snapshot", () => {
  test("serves only rows in a workspace the viewer holds, page by page, and refuses everyone else", async () => {
    const { t, target, owner, teammate, outsider } = await seed();
    const ids = [];
    for (const title of ["A", "B", "C"])
      ids.push(
        (
          await asUser(t, owner).mutation(api.extRows.createRow, {
            ...target,
            collection: "cards",
            title,
            fields: {},
          })
        ).id,
      );

    const seen: string[] = [];
    let after: unknown = undefined;
    for (let pages = 0; pages < 5; pages++) {
      const page: any = await asUser(t, teammate).query(
        api.extRows.scopeSnapshot,
        { workspace: target.workspace, limit: 2, after },
      );
      expect(page.rows.length).toBeLessThanOrEqual(2);
      seen.push(...page.rows.map((r: any) => String(r._id)));
      if (pages === 0) expect(typeof page.snapshotPosition).toBe("number");
      if (page.done) break;
      after = page.next;
    }
    expect(seen).toEqual(ids.map(String));

    for (const [user, workspace] of [
      [outsider, target.workspace],
      [teammate, `user:${owner}`],
      [teammate, "restricted:x"],
    ] as const)
      expect(
        await asUser(t, user).query(api.extRows.scopeSnapshot, { workspace }),
      ).toEqual({ rows: [], next: null, done: true, denied: true });

    await asUser(t, owner).mutation(api.extGrants.suspendGrant, target);
    expect(
      (
        await asUser(t, teammate).query(api.extRows.scopeSnapshot, {
          workspace: target.workspace,
        })
      ).rows,
    ).toEqual([]);
  });
});

test("a snapshot page fills to the byte budget and no further, then the next page picks up", async () => {
  const { t, target, owner, teammate } = await seed();
  const ids: string[] = [];
  for (let i = 0; i < 10; i++)
    ids.push(
      String(
        (
          await asUser(t, owner).mutation(api.extRows.createRow, {
            ...target,
            collection: "cards",
            title: `Card ${i}`,
            fields: {},
            body: String(i).repeat(60 * 1024),
          })
        ).id,
      ),
    );
  const stored = await t.run(async (ctx) =>
    Promise.all(ids.map((id) => ctx.db.get(id as Id<"ext_rows">))),
  );
  const first: any = await asUser(t, teammate).query(
    api.extRows.scopeSnapshot,
    { workspace: target.workspace },
  );
  const size = first.rows.length;
  expect(size).toBeGreaterThan(1);
  expect(size).toBeLessThan(ids.length);
  expect(first.done).toBe(false);
  expect(wireBytes({ rows: first.rows })).toBeLessThanOrEqual(
    SNAPSHOT_MAX_BYTES,
  );
  expect(wireBytes({ rows: stored.slice(0, size + 1) })).toBeGreaterThan(
    SNAPSHOT_MAX_BYTES,
  );
  const second: any = await asUser(t, teammate).query(
    api.extRows.scopeSnapshot,
    { workspace: target.workspace, after: first.next },
  );
  expect(second.done).toBe(true);
  expect(
    [...first.rows, ...second.rows].map((row: any) => String(row._id)),
  ).toEqual(ids);
});

test("a cursor that carries more tied rows than one page still reads its next page, and an oversized cursor is refused", async () => {
  const { t, target, owner, teammate } = await seed();
  const row = await asUser(t, owner).mutation(api.extRows.createRow, {
    ...target,
    collection: "cards",
    title: "Later",
    fields: {},
  });
  const created = await t.run(async (ctx) => ctx.db.get(row.id));
  const tied = (n: number) =>
    Array.from({ length: n }, (_, i) => `tied${String(i).padStart(4, "0")}`);
  const page: any = await asUser(t, teammate).query(api.extRows.scopeSnapshot, {
    workspace: target.workspace,
    after: { c: created!._creationTime - 1, s: tied(150) },
  });
  expect(page.denied).toBeUndefined();
  expect(page.rows.map((r: any) => String(r._id))).toEqual([String(row.id)]);
  expect(
    await asUser(t, teammate).query(api.extRows.scopeSnapshot, {
      workspace: target.workspace,
      after: { c: created!._creationTime - 1, s: tied(401) },
    }),
  ).toEqual({ rows: [], next: null, done: true, denied: true });
});

describe("revoking a grant blocks the extension at once", () => {
  test("a revoked or suspended grant fails the local half's pending calls, refuses its publishes, and refuses row writes", async () => {
    const { t, target, owner } = await seed();
    const token = "f".repeat(64);
    const mod = await t.run(async (ctx) => {
      await ctx.db.insert("api_tokens", {
        user_id: owner,
        token_hash: await hashToken(token),
        name: "cli",
        created_at: 1,
        last_used_at: 1,
      } as any);
      return ctx.db.insert("mods", {
        user_id: owner,
        name: EXT,
        manifest: {},
        code: "",
        local_code: "x",
        local_hash: "h",
        rev: 1,
        version: 0,
        enabled: true,
        created_at: 1,
        updated_at: 1,
      } as any);
    });
    const grant = (action: "grant" | "suspend" | "revoke") =>
      t.mutation(api.modLocal.cliSetLocalGrant, {
        api_token: token,
        name: EXT,
        action,
        ...(action === "grant" ? { capabilities: ["host.exec:sh"] } : {}),
      });
    const claim = () =>
      t.mutation(api.modLocal.cliClaimCalls, {
        api_token: token,
        names: [EXT],
        device_name: "host",
      });
    const publish = () =>
      t.mutation(api.modLocal.cliPublish, {
        api_token: token,
        name: EXT,
        key: "k",
        value: 1,
      });

    const local = await t.query(api.modLocal.cliLocalMods, {
      api_token: token,
    });
    expect(local.mods?.[0]?.grant).toBeNull();
    expect(await publish()).toEqual({
      error: "the extension grant is missing",
    });

    expect(await grant("grant")).toMatchObject({
      state: "granted",
      capabilities: ["host.exec:sh"],
    });
    expect(
      (await t.query(api.modLocal.cliLocalMods, { api_token: token })).mods?.[0]
        ?.grant,
    ).toMatchObject({ state: "granted", capabilities: ["host.exec:sh"] });
    expect(await publish()).toMatchObject({ ok: true });

    for (const action of ["suspend", "revoke"] as const) {
      if (action === "revoke") await grant("grant");
      const call = await asUser(t, owner).mutation(api.modCalls.webCall, {
        mod_id: mod,
        method: "refs",
        args: null,
      });
      expect(await grant(action)).toMatchObject({
        state: action === "suspend" ? "suspended" : "revoked",
      });
      expect(await t.run(async (ctx) => ctx.db.get(call))).toMatchObject({
        status: "failed",
        error: `the extension grant is ${action === "suspend" ? "suspended" : "revoked"}`,
      });
      expect((await claim()).calls).toEqual([]);
      await expect(
        asUser(t, owner).mutation(api.modCalls.webCall, {
          mod_id: mod,
          method: "refs",
          args: null,
        }),
      ).rejects.toThrow(
        `the extension grant is ${action === "suspend" ? "suspended" : "revoked"}`,
      );
      expect(await publish()).toEqual({
        error: `the extension grant is ${action === "suspend" ? "suspended" : "revoked"}`,
      });
    }

    await asUser(t, owner).mutation(api.extGrants.revokeGrant, target);
    await expect(
      asUser(t, owner).mutation(api.extRows.createRow, {
        ...target,
        collection: "cards",
        title: "Card",
        fields: {},
      }),
    ).rejects.toThrow("Missing capability: write:ext.cards");
  });
});

test("re-granting a suspended grant keeps its bound machine, so a machine-owner grant can be narrowed", async () => {
  const { t, owner } = await seed();
  const token = "a".repeat(64);
  await t.run(async (ctx) => {
    await ctx.db.insert("api_tokens", {
      user_id: owner,
      token_hash: await hashToken(token),
      name: "cli",
      created_at: 1,
      last_used_at: 1,
    } as any);
    await fixtureRows(ctx.db, "ext-rows-machine").device(owner, {
      device_id: "dev-1",
    });
    await ctx.db.insert("mods", {
      user_id: owner,
      name: "local.tools",
      manifest: {},
      code: "",
      local_code: "x",
      local_hash: "h",
      rev: 1,
      version: 0,
      enabled: true,
      created_at: 1,
      updated_at: 1,
    } as any);
  });
  const grant = (args: Record<string, unknown>) =>
    t.mutation(api.modLocal.cliSetLocalGrant, {
      api_token: token,
      name: "local.tools",
      ...args,
    } as any);
  expect(
    await grant({
      action: "grant",
      capabilities: ["host.unrestricted"],
      machine_id: "dev-1",
    }),
  ).toMatchObject({ state: "granted" });
  expect(await grant({ action: "suspend" })).toMatchObject({
    state: "suspended",
  });
  expect(
    await grant({ action: "grant", capabilities: ["host.exec:sh"] }),
  ).toMatchObject({ state: "granted", capabilities: ["host.exec:sh"] });
  const row = await t.run(async (ctx) =>
    ctx.db
      .query("ext_grants")
      .withIndex("by_workspace_extension", (q) =>
        q.eq("workspace", `user:${owner}`).eq("extension_id", "local.tools"),
      )
      .unique(),
  );
  expect(row).toMatchObject({
    machine_id: "dev-1",
    granted_by_machine_owner: true,
  });
});

import { expect, test } from "bun:test";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { dispatchScope } from "./extDispatch";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";

const MANIFEST = { name: "reader", permissions: { connectors: ["union"] } };

async function seed(shared: boolean) {
  const t = serverTest();
  const ids = await t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, "ext-dispatch");
    const member = await rows.user({ name: "Member" });
    const team = await rows.team({ name: "Team" });
    await rows.membership(member, team);
    const now = Date.now();
    await ctx.db.insert("event_sources", {
      workspace: `team:${team}`,
      team_id: team,
      owner_user_id: member,
      short_id: "src-1",
      provider: "app",
      name: "union",
      promote: [],
      status: "paused",
      created_at: now,
      updated_at: now,
    } as any);
    const mod = await ctx.db.insert("mods", {
      user_id: member,
      team_id: team,
      shared,
      name: "reader",
      manifest: MANIFEST,
      code: "",
      rev: 1,
      version: 0,
      enabled: true,
      created_at: now,
      updated_at: now,
    } as any);
    const workspace = shared ? `team:${team}` : `user:${member}`;
    await ctx.db.insert("ext_grants", {
      extension_id: "reader",
      version_range: ">=0",
      workspace,
      user_id: member,
      state: "granted",
      capabilities: ["read:union"],
      requested_capabilities: [],
      collections: [],
      created_at: now,
      updated_at: now,
    });
    return { member, team, mod };
  });
  return { t, ...ids };
}

const read = (mod: Id<"mods">, extra: Record<string, unknown> = {}) => ({
  mod_id: mod,
  method: "connector.read" as const,
  args_json: JSON.stringify(["union", "issues", {}]),
  ...extra,
});

test("the grant check and the connector read use one scope, taken from the mod", () => {
  const user = "u1" as Id<"users">;
  const team = "t1" as Id<"teams">;
  expect(dispatchScope({ user_id: user, team_id: team, shared: true })).toEqual(
    { key: `team:${team}`, workspace: "team", team_id: team },
  );
  for (const mod of [
    { user_id: user, team_id: team, shared: false },
    { user_id: user, shared: true },
    { user_id: user },
  ])
    expect(dispatchScope(mod)).toEqual({
      key: `user:${user}`,
      workspace: "personal",
    });
});

test("a personal mod with a personal read grant cannot read its team's connector, and cannot name a team", async () => {
  const { t, member, mod } = await seed(false);
  await expect(
    asUser(t, member).action(
      api.extDispatch.call,
      read(mod, { team_id: "anything" }) as any,
    ),
  ).rejects.toThrow();
  const res = await asUser(t, member)
    .action(api.extDispatch.call, read(mod))
    .catch((err: unknown) => ({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }));
  expect(res.ok).toBe(false);
  expect(String(res.error)).not.toContain("src-1");
});

test("a shared team mod reads through the team's connector", async () => {
  const { t, member, mod } = await seed(true);
  const res = await asUser(t, member)
    .action(api.extDispatch.call, read(mod))
    .catch((err: unknown) => ({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }));
  expect(res).toMatchObject({ ok: false, error: "src-1 is paused" });
});

const SERVER_MANIFEST = {
  name: "linear-sync",
  server: "server.ts",
  permissions: {
    fetch: [
      "https://api.linear.app",
      "https://graph.linear.app",
      "https://uploads.linear.app",
    ],
  },
  secrets: [
    {
      name: "LINEAR_KEY",
      origins: ["https://api.linear.app", "https://graph.linear.app"],
    },
    { name: "UPLOAD_KEY", origins: ["https://uploads.linear.app"] },
  ],
};
const SERVER_CODE = `extension.action("sync", async (ctx, payload) => payload);`;
const RELAY_KEY = Buffer.alloc(32, 9).toString("base64url");
const RELAY_ENV = ["RELAY_URL", "RELAY_AUDIENCE", "RELAY_HMAC_KEY"] as const;
const SECRETS_KEY_ENV = "CONNECTION_SECRETS_KEY";

type RelayCall = { url: string; headers: Record<string, string>; body: any };

async function withServerEnv<T>(
  relay: boolean,
  run: (calls: RelayCall[]) => Promise<T>,
): Promise<T> {
  const saved = Object.fromEntries(
    [...RELAY_ENV, SECRETS_KEY_ENV].map((name) => [name, process.env[name]]),
  );
  const realFetch = globalThis.fetch;
  const calls: RelayCall[] = [];
  process.env[SECRETS_KEY_ENV] = "test-deployment-key-0123456789abcdef";
  for (const name of RELAY_ENV) delete process.env[name];
  if (relay) {
    process.env.RELAY_URL = "https://relay.codecast.test";
    process.env.RELAY_AUDIENCE = "cell-A";
    process.env.RELAY_HMAC_KEY = RELAY_KEY;
  }
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push({
      url: String(url),
      headers: { ...(init?.headers ?? {}) },
      body: JSON.parse(init.body),
    });
    return Response.json({
      phase: "completed",
      value: { synced: 3 },
      logs: ["synced"],
      outboundRequests: 1,
      outputBytes: 10,
    });
  }) as typeof fetch;
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = realFetch;
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
}

async function seedServerMod(
  grantState: "granted" | "suspended" | "revoked" | "requested" | null,
  options: { serverCode?: string | null; enabled?: boolean } = {},
) {
  const t = serverTest();
  const ids = await t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, "ext-dispatch-server");
    const author = await rows.user({ name: "Author" });
    const stranger = await rows.user({ name: "Stranger" });
    const team = await rows.team({ name: "Team" });
    await rows.membership(author, team);
    const now = Date.now();
    const mod = await ctx.db.insert("mods", {
      user_id: author,
      team_id: team,
      shared: true,
      name: "linear-sync",
      manifest: SERVER_MANIFEST,
      code: "",
      ...(options.serverCode === null
        ? {}
        : { server_code: options.serverCode ?? SERVER_CODE }),
      rev: 1,
      version: 0,
      enabled: options.enabled ?? true,
      created_at: now,
      updated_at: now,
    } as any);
    if (grantState)
      await ctx.db.insert("ext_grants", {
        extension_id: "linear-sync",
        version_range: ">=0",
        workspace: `team:${team}`,
        team_id: team,
        user_id: author,
        state: grantState,
        capabilities: [
          "net:https://api.linear.app",
          "net:https://graph.linear.app",
          "secret:LINEAR_KEY",
          "read:issues",
          "host.exec:sh",
        ],
        requested_capabilities: [],
        collections: [],
        created_at: now,
        updated_at: now,
      });
    return { author, stranger, team, mod };
  });
  return { t, ...ids };
}

const runSync = (mod: Id<"mods">) => ({
  mod_id: mod,
  name: "sync",
  payload_json: JSON.stringify({ since: 1 }),
});

test("a server run needs a granted extension, a server half and a caller who reaches the mod", async () => {
  await withServerEnv(true, async (calls) => {
    for (const state of [null, "requested", "suspended", "revoked"] as const) {
      const { t, author, mod } = await seedServerMod(state);
      const res = await asUser(t, author).action(
        api.extDispatch.runServer,
        runSync(mod),
      );
      expect(res).toEqual({
        ok: false,
        error: `the extension grant for linear-sync is ${state ?? "uninstalled"}`,
      });
    }
    const off = await seedServerMod("granted", { enabled: false });
    expect(
      await asUser(off.t, off.author).action(
        api.extDispatch.runServer,
        runSync(off.mod),
      ),
    ).toEqual({ ok: false, error: "linear-sync is turned off" });
    const noServer = await seedServerMod("granted", { serverCode: null });
    expect(
      await asUser(noServer.t, noServer.author).action(
        api.extDispatch.runServer,
        runSync(noServer.mod),
      ),
    ).toEqual({ ok: false, error: "linear-sync has no server half" });
    const granted = await seedServerMod("granted");
    expect(
      await asUser(granted.t, granted.stranger).action(
        api.extDispatch.runServer,
        runSync(granted.mod),
      ),
    ).toEqual({ ok: false, error: "this mod is not one you run" });
    expect(calls).toEqual([]);
  });
});

test("a granted server run forwards the grant's server capabilities and only origin-bound granted secrets", async () => {
  await withServerEnv(true, async (calls) => {
    const { t, author, mod } = await seedServerMod("granted");
    for (const [secret, value] of [
      ["LINEAR_KEY", "lin-value"],
      ["UPLOAD_KEY", "upload-value"],
    ])
      await asUser(t, author).action(api.modSecrets.webSet, {
        mod_id: mod,
        secret,
        value,
      });
    const res = await asUser(t, author).action(
      api.extDispatch.runServer,
      runSync(mod),
    );
    expect(res).toEqual({
      ok: true,
      value: { synced: 3 },
      logs: ["synced"],
      phase: "completed",
    });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call.url).toBe("https://relay.codecast.test/ext/run");
    const [, payload] = call.headers.authorization.split(".");
    expect(
      JSON.parse(Buffer.from(payload, "base64url").toString()),
    ).toMatchObject({
      purpose: "ext-run",
      audience: "cell-A",
      extension_id: "linear-sync",
    });
    expect(call.body).toEqual({
      extensionId: "linear-sync",
      source: SERVER_CODE,
      entry: { kind: "action", name: "sync" },
      payload: { since: 1 },
      grants: [
        "net:https://api.linear.app",
        "net:https://graph.linear.app",
        "secret:LINEAR_KEY",
        "read:issues",
      ],
      caller: { read: [], write: [] },
      secrets: {
        LINEAR_KEY: {
          value: "lin-value",
          origins: ["https://api.linear.app", "https://graph.linear.app"],
        },
      },
      limits: { cpuTimeoutMs: 2_000, wallTimeoutMs: 30_000 },
    });
  });
});

test("a server run fails closed when the relay is not configured", async () => {
  await withServerEnv(false, async (calls) => {
    const { t, author, mod } = await seedServerMod("granted");
    const res = await asUser(t, author).action(
      api.extDispatch.runServer,
      runSync(mod),
    );
    expect(res.ok).toBe(false);
    expect(res.error).toContain("RELAY_URL");
    expect(calls).toEqual([]);
  });
});

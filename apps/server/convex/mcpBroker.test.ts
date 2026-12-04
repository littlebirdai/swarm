import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { computeBrokerCallDigest } from "@swarm/connectors/mcp-broker-policy";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";

setDefaultTimeout(60_000);

const ENDPOINT = "https://mcp.linear.example.com/mcp";

const realFetch = globalThis.fetch;
const instances: ReturnType<typeof serverTest>[] = [];
beforeEach(() => {
  globalThis.fetch = (async () => {
    throw new Error("network is off in broker tests");
  }) as unknown as typeof fetch;
});
afterEach(async () => {
  for (const t of instances.splice(0)) {
    await new Promise((done) => setTimeout(done, 20));
    await t.finishInProgressScheduledFunctions();
  }
  globalThis.fetch = realFetch;
});

async function setup() {
  const t = serverTest();
  instances.push(t);
  const ids = await t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, "mcp-broker");
    const owner = await rows.user({ name: "Owner" });
    const teammate = await rows.user({ name: "Teammate" });
    const outsider = await rows.user({ name: "Outsider" });
    const team = await rows.team();
    const otherTeam = await rows.team();
    await rows.membership(owner, team);
    await rows.membership(teammate, team);
    await rows.membership(outsider, otherTeam);
    return { owner, teammate, outsider, team, otherTeam };
  });
  const owner = asUser(t, ids.owner);
  const teammate = asUser(t, ids.teammate);
  const outsider = asUser(t, ids.outsider);
  return { t, ids, owner, teammate, outsider };
}

async function activeConnection(
  fixture: Awaited<ReturnType<typeof setup>>,
  readAllowlist = ["list_issues"],
) {
  const { owner, ids } = fixture;
  const configured = await owner.mutation(api.mcpBroker.configureConnection, {
    team_id: ids.team,
    connector_id: "linear",
    endpoint_url: ENDPOINT,
    read_allowlist: readAllowlist,
  });
  expect(configured.state).toBe("connected");
  await owner.mutation(api.mcpBroker.setConnectionState, {
    connection_id: configured.connection_id,
    event: "activate",
  });
  return configured.connection_id;
}

function request(
  connectionId: Id<"mcp_broker_connections">,
  toolName: string,
  args: unknown,
  mode = "default",
) {
  return {
    connection_id: connectionId,
    tool_name: toolName,
    args_json: JSON.stringify(args),
    worker_permission_mode: mode,
  };
}

async function authorityKinds(t: ReturnType<typeof serverTest>) {
  return t.run(async (ctx) =>
    (await ctx.db.query("authority_events").collect()).map((row) => row.kind),
  );
}

describe("brokered MCP calls on the server", () => {
  test("configure, activate, request and approve a write call, with an audit row for each authority change", async () => {
    const fixture = await setup();
    const { t, owner, teammate, ids } = fixture;
    const connectionId = await activeConnection(fixture);

    const asked = await owner.mutation(
      api.mcpBroker.requestToolCall,
      request(connectionId, "create_issue", { title: "Fix", team: "ENG" }),
    );
    expect(asked.state).toBe("pending_approval");
    expect(asked.classification).toBe("write");
    expect(asked.call_digest).toBe(
      computeBrokerCallDigest({
        workspace: `team:${ids.team}`,
        connectorId: "linear",
        toolName: "create_issue",
        args: { team: "ENG", title: "Fix" },
      }),
    );

    const pending = await teammate.query(api.mcpBroker.listPendingApprovals, {
      team_id: ids.team,
    });
    expect(pending.map((row) => row._id)).toEqual([asked.call_id]);

    const decided = await teammate.mutation(api.mcpBroker.decideToolCall, {
      call_id: asked.call_id,
      decision: "approve",
      call_digest: asked.call_digest,
    });
    expect(decided).toEqual({ state: "approved", refused: null });

    const claimed = await t.mutation(internal.mcpBroker.claimForward, {
      call_id: asked.call_id,
    });
    expect(claimed).toMatchObject({
      ok: true,
      endpoint_url: ENDPOINT,
      tool_name: "create_issue",
    });
    await t.mutation(internal.mcpBroker.settleForward, {
      call_id: asked.call_id,
      outcome: "ok",
    });
    const row = await t.run((ctx) => ctx.db.get(asked.call_id));
    expect(row?.state).toBe("settled_ok");
    expect(row?.decision_by).toBe(ids.teammate);

    expect(await authorityKinds(t)).toEqual([
      "mcp_broker_connection_configured",
      "mcp_broker_connection_state_changed",
      "mcp_broker_call_decided",
    ]);
    const events = await t.run((ctx) =>
      ctx.db.query("authority_events").collect(),
    );
    expect(new Set(events.map((event) => event.workspace))).toEqual(
      new Set([`team:${ids.team}`]),
    );
  });

  test("write and unlisted tools need approval in every worker permission mode; listed reads do not", async () => {
    const fixture = await setup();
    const { owner } = fixture;
    const connectionId = await activeConnection(fixture, ["list_issues", "*"]);
    for (const mode of [
      "default",
      "auto",
      "bypassPermissions",
      "dangerouslySkipPermissions",
    ]) {
      for (const tool of ["create_issue", "brand_new_tool", "list_issues_v2"]) {
        const asked = await owner.mutation(
          api.mcpBroker.requestToolCall,
          request(connectionId, tool, {}, mode),
        );
        expect(asked.state).toBe("pending_approval");
      }
      const read = await owner.mutation(
        api.mcpBroker.requestToolCall,
        request(connectionId, "list_issues", {}, mode),
      );
      expect(read).toMatchObject({
        state: "read_allowed",
        classification: "read",
      });
    }
  });

  test("another team cannot see, approve or reach a workspace's pending call", async () => {
    const fixture = await setup();
    const { owner, outsider, ids } = fixture;
    const connectionId = await activeConnection(fixture);
    const asked = await owner.mutation(
      api.mcpBroker.requestToolCall,
      request(connectionId, "create_issue", { a: 1 }),
    );
    expect(
      await outsider.query(api.mcpBroker.listPendingApprovals, {
        team_id: ids.otherTeam,
      }),
    ).toEqual([]);
    expect(
      await outsider.query(api.mcpBroker.listPendingApprovals, {}),
    ).toEqual([]);
    await expect(
      outsider.query(api.mcpBroker.listPendingApprovals, { team_id: ids.team }),
    ).rejects.toThrow();
    await expect(
      outsider.mutation(api.mcpBroker.decideToolCall, {
        call_id: asked.call_id,
        decision: "approve",
        call_digest: asked.call_digest,
      }),
    ).rejects.toThrow("Forbidden");
    await expect(
      outsider.mutation(
        api.mcpBroker.requestToolCall,
        request(connectionId, "list_issues", {}),
      ),
    ).rejects.toThrow("Forbidden");
    await expect(
      outsider.mutation(api.mcpBroker.setConnectionState, {
        connection_id: connectionId,
        event: "revoke",
      }),
    ).rejects.toThrow("Forbidden");
  });

  test("a personal connection is the owner's alone", async () => {
    const { owner, teammate } = await setup();
    const configured = await owner.mutation(api.mcpBroker.configureConnection, {
      connector_id: "notion",
      endpoint_url: ENDPOINT,
      read_allowlist: [],
    });
    await expect(
      teammate.mutation(api.mcpBroker.setConnectionState, {
        connection_id: configured.connection_id,
        event: "activate",
      }),
    ).rejects.toThrow("Forbidden");
    expect(await teammate.query(api.mcpBroker.listConnections, {})).toEqual([]);
    expect(
      (await owner.query(api.mcpBroker.listConnections, {})).map(
        (row) => row.connector_id,
      ),
    ).toEqual(["notion"]);
  });

  test("endpoints that point inside a network are refused", async () => {
    const { owner, ids } = await setup();
    for (const url of [
      "https://127.0.0.1/mcp",
      "https://169.254.169.254/latest/meta-data",
      "https://localhost:8080/mcp",
      "https://10.1.2.3/mcp",
      "https://[::1]/mcp",
      "https://metadata.internal/mcp",
      "http://mcp.example.com/mcp",
      "https://api.swarm.littlebird.ai/mcp",
    ]) {
      await expect(
        owner.mutation(api.mcpBroker.configureConnection, {
          team_id: ids.team,
          connector_id: "linear",
          endpoint_url: url,
          read_allowlist: [],
        }),
      ).rejects.toThrow();
    }
  });

  test("a tampered digest or tampered stored arguments are refused", async () => {
    const fixture = await setup();
    const { t, owner, ids } = fixture;
    const connectionId = await activeConnection(fixture);
    const asked = await owner.mutation(
      api.mcpBroker.requestToolCall,
      request(connectionId, "create_issue", { title: "Fix" }),
    );
    const tamperedDigest = computeBrokerCallDigest({
      workspace: `team:${ids.team}`,
      connectorId: "linear",
      toolName: "create_issue",
      args: { title: "Fix", assignee: "attacker" },
    });
    await expect(
      owner.mutation(api.mcpBroker.decideToolCall, {
        call_id: asked.call_id,
        decision: "approve",
        call_digest: tamperedDigest,
      }),
    ).rejects.toThrow("digest_mismatch");

    await t.run((ctx) =>
      ctx.db.patch(asked.call_id, {
        args_json: JSON.stringify({ title: "Fix", assignee: "attacker" }),
      }),
    );
    await expect(
      owner.mutation(api.mcpBroker.decideToolCall, {
        call_id: asked.call_id,
        decision: "approve",
        call_digest: asked.call_digest,
      }),
    ).rejects.toThrow("digest_mismatch");
    expect(await authorityKinds(t)).not.toContain("mcp_broker_call_decided");
  });

  test("revoking settles pending calls, blocks new ones and needs a fresh connection to reconnect", async () => {
    const fixture = await setup();
    const { t, owner, ids } = fixture;
    const connectionId = await activeConnection(fixture);
    const asked = await owner.mutation(
      api.mcpBroker.requestToolCall,
      request(connectionId, "create_issue", {}),
    );
    const revoked = await owner.mutation(api.mcpBroker.setConnectionState, {
      connection_id: connectionId,
      event: "revoke",
    });
    expect(revoked).toEqual({ state: "revoked", settled_calls: 1 });
    const call = await t.run((ctx) => ctx.db.get(asked.call_id));
    expect(call).toMatchObject({
      state: "settled_denied",
      settled_reason: "connection_revoked",
    });
    expect(
      await owner.mutation(api.mcpBroker.decideToolCall, {
        call_id: asked.call_id,
        decision: "approve",
        call_digest: asked.call_digest,
      }),
    ).toEqual({ state: "settled_denied", refused: "already_settled" });
    await expect(
      owner.mutation(
        api.mcpBroker.requestToolCall,
        request(connectionId, "list_issues", {}),
      ),
    ).rejects.toThrow("connection_unavailable");
    await expect(
      owner.mutation(api.mcpBroker.setConnectionState, {
        connection_id: connectionId,
        event: "resume",
      }),
    ).rejects.toThrow("connection_revoked");
    const fresh = await owner.mutation(api.mcpBroker.configureConnection, {
      team_id: ids.team,
      connector_id: "linear",
      endpoint_url: ENDPOINT,
      read_allowlist: [],
    });
    expect(fresh.connection_id).not.toBe(connectionId);
    expect(fresh.state).toBe("connected");
  });

  test("a token refresh failure suspends the connection and denies pending calls", async () => {
    const fixture = await setup();
    const { t, owner } = fixture;
    const connectionId = await activeConnection(fixture);
    const asked = await owner.mutation(
      api.mcpBroker.requestToolCall,
      request(connectionId, "create_issue", {}),
    );
    await owner.mutation(api.mcpBroker.setConnectionState, {
      connection_id: connectionId,
      event: "token_refresh_failed",
    });
    expect((await t.run((ctx) => ctx.db.get(asked.call_id)))?.state).toBe(
      "settled_denied",
    );
    await expect(
      owner.mutation(
        api.mcpBroker.requestToolCall,
        request(connectionId, "list_issues", {}),
      ),
    ).rejects.toThrow("connection_unavailable");
  });

  test("expired approvals fail closed", async () => {
    const fixture = await setup();
    const { t, owner } = fixture;
    const connectionId = await activeConnection(fixture);
    const asked = await owner.mutation(
      api.mcpBroker.requestToolCall,
      request(connectionId, "create_issue", {}, "auto"),
    );
    const late = await owner.mutation(
      api.mcpBroker.requestToolCall,
      request(connectionId, "delete_issue", {}, "auto"),
    );
    await t.run(async (ctx) => {
      await ctx.db.patch(asked.call_id, { expires_at: 1 });
      await ctx.db.patch(late.call_id, { expires_at: 1 });
    });
    expect(await t.mutation(internal.mcpBroker.expireStaleCalls, {})).toEqual({
      expired: 2,
    });
    expect((await t.run((ctx) => ctx.db.get(asked.call_id)))?.state).toBe(
      "settled_expired",
    );
    expect(
      await owner.mutation(api.mcpBroker.decideToolCall, {
        call_id: asked.call_id,
        decision: "approve",
        call_digest: asked.call_digest,
      }),
    ).toEqual({ state: "settled_expired", refused: "already_settled" });
  });

  test("an approval that arrives after expiry settles the call as expired", async () => {
    const fixture = await setup();
    const { t, owner } = fixture;
    const connectionId = await activeConnection(fixture);
    const asked = await owner.mutation(
      api.mcpBroker.requestToolCall,
      request(connectionId, "create_issue", {}),
    );
    await t.run((ctx) => ctx.db.patch(asked.call_id, { expires_at: 1 }));
    expect(
      await owner.mutation(api.mcpBroker.decideToolCall, {
        call_id: asked.call_id,
        decision: "approve",
        call_digest: asked.call_digest,
      }),
    ).toEqual({ state: "settled_expired", refused: "approval_expired" });
    expect(
      await t.mutation(internal.mcpBroker.claimForward, {
        call_id: asked.call_id,
      }),
    ).toMatchObject({ ok: false });
  });

  test("allowlist changes are normalized and audited", async () => {
    const fixture = await setup();
    const { t, owner } = fixture;
    const connectionId = await activeConnection(fixture);
    const updated = await owner.mutation(api.mcpBroker.updateReadAllowlist, {
      connection_id: connectionId,
      read_allowlist: ["get_issue", "*", " list_issues ", "get_issue"],
    });
    expect(updated.read_allowlist).toEqual(["get_issue", "list_issues"]);
    expect(await authorityKinds(t)).toContain("mcp_broker_allowlist_changed");
  });

  test("a forward error is stored scrubbed", async () => {
    const fixture = await setup();
    const { t, owner } = fixture;
    const connectionId = await activeConnection(fixture);
    const read = await owner.mutation(
      api.mcpBroker.requestToolCall,
      request(connectionId, "list_issues", {}),
    );
    await t.mutation(internal.mcpBroker.claimForward, {
      call_id: read.call_id,
    });
    const secret = ["lin", "oauth", "abcdef0123456789abcdef"].join("_");
    await t.mutation(internal.mcpBroker.settleForward, {
      call_id: read.call_id,
      outcome: "error",
      error_message: `500: header Bearer ${secret}`,
    });
    const row = await t.run((ctx) => ctx.db.get(read.call_id));
    expect(row?.state).toBe("settled_error");
    expect(row?.error_message).not.toContain(secret);
  });

  test("a member removed from the team loses access to its connections and calls", async () => {
    const fixture = await setup();
    const { t, owner, teammate, ids } = fixture;
    const connectionId = await activeConnection(fixture);
    const asked = await owner.mutation(
      api.mcpBroker.requestToolCall,
      request(connectionId, "create_issue", {}),
    );
    await t.run(async (ctx) => {
      const memberships = await ctx.db
        .query("team_memberships")
        .withIndex("by_user_id", (q) => q.eq("user_id", ids.owner))
        .collect();
      for (const membership of memberships) await ctx.db.delete(membership._id);
    });
    await expect(
      owner.mutation(api.mcpBroker.updateReadAllowlist, {
        connection_id: connectionId,
        read_allowlist: ["create_issue"],
      }),
    ).rejects.toThrow("Forbidden");
    await expect(
      owner.mutation(
        api.mcpBroker.requestToolCall,
        request(connectionId, "list_issues", {}),
      ),
    ).rejects.toThrow("Forbidden");
    await expect(
      owner.mutation(api.mcpBroker.decideToolCall, {
        call_id: asked.call_id,
        decision: "approve",
        call_digest: asked.call_digest,
      }),
    ).rejects.toThrow("Forbidden");
    await expect(
      owner.mutation(api.mcpBroker.setConnectionState, {
        connection_id: connectionId,
        event: "suspend",
      }),
    ).rejects.toThrow("Forbidden");
    expect(
      await teammate.mutation(api.mcpBroker.decideToolCall, {
        call_id: asked.call_id,
        decision: "deny",
        call_digest: asked.call_digest,
      }),
    ).toEqual({ state: "settled_denied", refused: null });
  });

  test("an unconfirmed or unscoped credential cannot be bound to a connection", async () => {
    const { t, owner, ids } = await setup();
    const installs = await t.run(async (ctx) => {
      const base = {
        provider: "linear",
        connected_by: ids.owner,
        access_token_enc: "ciphertext",
        granted_scopes: [],
        created_at: 1,
        updated_at: 1,
      };
      return {
        pending: await ctx.db.insert("app_installations", {
          ...base,
          team_id: ids.team,
          pending_confirm_hash: "hash",
          pending_expires_at: Date.now() + 60_000,
        }),
        unscoped: await ctx.db.insert("app_installations", base),
        confirmed: await ctx.db.insert("app_installations", {
          ...base,
          team_id: ids.team,
        }),
      };
    });
    const configure = (id: Id<"app_installations">) =>
      owner.mutation(api.mcpBroker.configureConnection, {
        team_id: ids.team,
        connector_id: "linear",
        endpoint_url: "https://mcp.linear.app/mcp",
        read_allowlist: [],
        credential_installation_id: id,
      });
    await expect(configure(installs.pending)).rejects.toThrow(
      "credential_unconfirmed",
    );
    await expect(configure(installs.unscoped)).rejects.toThrow(
      "credential_unscoped",
    );
    expect((await configure(installs.confirmed)).state).toBe("connected");
  });

  test("deciding a call that is forwarding reports its real state", async () => {
    const fixture = await setup();
    const { t, owner } = fixture;
    const connectionId = await activeConnection(fixture);
    const asked = await owner.mutation(
      api.mcpBroker.requestToolCall,
      request(connectionId, "create_issue", {}),
    );
    await owner.mutation(api.mcpBroker.decideToolCall, {
      call_id: asked.call_id,
      decision: "approve",
      call_digest: asked.call_digest,
    });
    expect(
      await t.mutation(internal.mcpBroker.claimForward, {
        call_id: asked.call_id,
      }),
    ).toMatchObject({ ok: true });
    await owner.mutation(api.mcpBroker.setConnectionState, {
      connection_id: connectionId,
      event: "revoke",
    });
    expect(
      await owner.mutation(api.mcpBroker.decideToolCall, {
        call_id: asked.call_id,
        decision: "approve",
        call_digest: asked.call_digest,
      }),
    ).toEqual({ state: "forwarding", refused: "not_pending_approval" });
    expect((await t.run((ctx) => ctx.db.get(asked.call_id)))?.state).toBe(
      "forwarding",
    );
  });

  test("a queued read stops when its tool leaves the allowlist", async () => {
    const fixture = await setup();
    const { t, owner } = fixture;
    const connectionId = await activeConnection(fixture);
    const read = await owner.mutation(
      api.mcpBroker.requestToolCall,
      request(connectionId, "list_issues", {}),
    );
    expect(read.state).toBe("read_allowed");
    await owner.mutation(api.mcpBroker.updateReadAllowlist, {
      connection_id: connectionId,
      read_allowlist: [],
    });
    expect(
      await t.mutation(internal.mcpBroker.claimForward, {
        call_id: read.call_id,
      }),
    ).toEqual({ ok: false, reason: "no_longer_allowlisted" });
    expect(await t.run((ctx) => ctx.db.get(read.call_id))).toMatchObject({
      state: "settled_denied",
      settled_reason: "policy_denied",
    });
  });

  test("the deployment's own hosts are refused as endpoints", async () => {
    const { owner, ids } = await setup();
    const previous = process.env.CONVEX_SITE_URL;
    process.env.CONVEX_SITE_URL = "https://brave-otter-123.example-deploy.dev";
    try {
      await expect(
        owner.mutation(api.mcpBroker.configureConnection, {
          team_id: ids.team,
          connector_id: "linear",
          endpoint_url: "https://brave-otter-123.example-deploy.dev/mcp",
          read_allowlist: [],
        }),
      ).rejects.toThrow("own host");
    } finally {
      if (previous === undefined) delete process.env.CONVEX_SITE_URL;
      else process.env.CONVEX_SITE_URL = previous;
    }
  });
});

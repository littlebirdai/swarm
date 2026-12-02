import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { api, internal } from "./_generated/api";

import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import { encryptConnectionSecret } from "./tokenConnectors";

setDefaultTimeout(60_000);

const ENDPOINT = "https://mcp.tracker.example.com/mcp";
const SECRETS_KEY = "test-connection-secrets-key";
const UPSTREAM_TOKEN = ["sntrys", "upstreamSecretValue123456789"].join("_");
const OWNER_API_TOKEN = "owner-api-token-for-broker-tests";
const OTHER_API_TOKEN = "other-api-token-for-broker-tests";

type Seen = { url: string; headers: Record<string, string>; body: string };

let upstreamCalls: Seen[] = [];
let resolvedAddress = "93.184.216.34";
const realFetch = globalThis.fetch;

function fakeFetch() {
  globalThis.fetch = (async (input: unknown, init: any = {}) => {
    const url = String(input);
    if (url.includes("dns-query") || url.includes("dns.google")) {
      const type = new URL(url).searchParams.get("type");
      return new Response(
        JSON.stringify({
          Status: 0,
          Answer:
            type === "A" ? [{ type: 1, data: resolvedAddress, TTL: 0 }] : [],
        }),
        { status: 200, headers: { "content-type": "application/dns-json" } },
      );
    }
    if (!url.startsWith(ENDPOINT))
      throw new Error(`unexpected request to ${url}`);
    upstreamCalls.push({
      url,
      headers: { ...(init.headers ?? {}) },
      body: String(init.body ?? ""),
    });
    const rpc = JSON.parse(String(init.body)) as { id: string; method: string };
    const result =
      rpc.method === "tools/list"
        ? { tools: [{ name: "list_issues" }, { name: "create_issue" }] }
        : {
            content: [{ type: "text", text: `done with ${UPSTREAM_TOKEN}` }],
            access_token: UPSTREAM_TOKEN,
          };
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  }) as typeof fetch;
}

beforeEach(() => {
  upstreamCalls = [];
  resolvedAddress = "93.184.216.34";
  process.env.CONNECTION_SECRETS_KEY = SECRETS_KEY;
  fakeFetch();
});
const instances: ReturnType<typeof serverTest>[] = [];
afterEach(async () => {
  for (const t of instances.splice(0)) {
    await new Promise((done) => setTimeout(done, 20));
    await t.finishInProgressScheduledFunctions();
  }
  globalThis.fetch = realFetch;
  delete process.env.CONNECTION_SECRETS_KEY;
});

async function setup() {
  const t = serverTest();
  instances.push(t);
  const ids = await t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, "mcp-broker-capability");
    const owner = await rows.user({ name: "Owner" });
    const other = await rows.user({ name: "Other" });
    const team = await rows.team();
    await rows.membership(owner, team);
    await rows.token(owner, OWNER_API_TOKEN);
    await rows.token(other, OTHER_API_TOKEN);
    const installation = await ctx.db.insert("app_installations", {
      provider: "sentry",
      team_id: team,
      connected_by: owner,
      access_token_enc: await encryptConnectionSecret(
        UPSTREAM_TOKEN,
        SECRETS_KEY,
      ),
      granted_scopes: [],
      created_at: Date.now(),
      updated_at: Date.now(),
    } as any);
    return { owner, other, team, installation };
  });
  const owner = asUser(t, ids.owner);
  const configured = await owner.mutation(api.mcpBroker.configureConnection, {
    team_id: ids.team,
    connector_id: "tracker",
    endpoint_url: ENDPOINT,
    read_allowlist: ["list_issues"],
    credential_installation_id: ids.installation,
  });
  await owner.mutation(api.mcpBroker.setConnectionState, {
    connection_id: configured.connection_id,
    event: "activate",
  });
  const mint = (session_id: string, api_token = OWNER_API_TOKEN) =>
    t.mutation(api.mcpBrokerCapability.mintCapability, {
      api_token,
      session_id,
      team_id: ids.team,
    });
  const settle = async () => {
    await new Promise((done) => setTimeout(done, 20));
    await t.finishInProgressScheduledFunctions();
  };
  return {
    t,
    ids,
    owner,
    connectionId: configured.connection_id,
    mint,
    settle,
  };
}

function call(capability: string, tool_name: string, args: unknown) {
  return {
    capability,
    connector_id: "tracker",
    tool_name,
    args_json: JSON.stringify(args),
  };
}

describe("brokered MCP capability", () => {
  test("a read call forwards with the broker's credential and the worker sees no upstream token", async () => {
    const { t, mint, settle } = await setup();
    const minted = await mint("session-a");
    expect(minted.capability.startsWith("cmbk_")).toBe(true);
    const connections = await t.query(
      api.mcpBrokerCapability.connectionsForCapability,
      { capability: minted.capability },
    );
    const asked = await t.mutation(
      api.mcpBrokerCapability.callForCapability,
      call(minted.capability, "list_issues", { team: "ENG" }),
    );
    expect(asked.state).toBe("read_allowed");
    await settle();
    const status = await t.query(api.mcpBrokerCapability.statusForCapability, {
      capability: minted.capability,
      call_id: asked.call_id,
    });
    expect(status.state).toBe("settled_ok");
    expect(upstreamCalls).toHaveLength(1);
    expect(upstreamCalls[0]!.headers.authorization).toBe(
      `Bearer ${UPSTREAM_TOKEN}`,
    );
    const workerFacing = JSON.stringify({ minted, connections, asked, status });
    expect(workerFacing).not.toContain(UPSTREAM_TOKEN);
    expect(workerFacing).not.toContain("upstreamSecretValue");
    expect(JSON.parse(status.result_json!).content[0].text).toBe(
      "done with [redacted]",
    );
  });

  test("a write call holds for approval and never reaches upstream until a person approves", async () => {
    const { t, owner, mint, settle } = await setup();
    const { capability } = await mint("session-a");
    const asked = await t.mutation(
      api.mcpBrokerCapability.callForCapability,
      call(capability, "create_issue", { title: "Fix" }),
    );
    expect(asked.state).toBe("pending_approval");
    await settle();
    expect(upstreamCalls).toHaveLength(0);
    expect(
      await t.action(internal.mcpBrokerForward.forwardCall, {
        call_id: asked.call_id,
      }),
    ).toEqual({ ok: false });
    expect(upstreamCalls).toHaveLength(0);

    const pending = await owner.query(
      api.mcpBrokerViews.listViewerApprovals,
      {},
    );
    expect(pending.map((row) => [row.connector_id, row.tool_name])).toEqual([
      ["tracker", "create_issue"],
    ]);
    expect(pending[0]!.args_preview).toBe('{"title":"Fix"}');

    await owner.mutation(api.mcpBroker.decideToolCall, {
      call_id: asked.call_id,
      decision: "approve",
      call_digest: asked.call_digest,
    });
    await settle();
    expect(upstreamCalls).toHaveLength(1);
    const status = await t.query(api.mcpBrokerCapability.statusForCapability, {
      capability,
      call_id: asked.call_id,
    });
    expect(status.state).toBe("settled_ok");
  });

  test("a denied write call fails closed and never forwards", async () => {
    const { t, owner, mint, settle } = await setup();
    const { capability } = await mint("session-a");
    const asked = await t.mutation(
      api.mcpBrokerCapability.callForCapability,
      call(capability, "create_issue", { title: "Fix" }),
    );
    await owner.mutation(api.mcpBroker.decideToolCall, {
      call_id: asked.call_id,
      decision: "deny",
      call_digest: asked.call_digest,
    });
    await settle();
    await t.action(internal.mcpBrokerForward.forwardCall, {
      call_id: asked.call_id,
    });
    const status = await t.query(api.mcpBrokerCapability.statusForCapability, {
      capability,
      call_id: asked.call_id,
    });
    expect(status).toMatchObject({
      state: "settled_denied",
      settled_reason: "approval_denied",
    });
    expect(upstreamCalls).toHaveLength(0);
  });

  test("an approval past its expiry fails closed", async () => {
    const { t, owner, mint } = await setup();
    const { capability } = await mint("session-a");
    const asked = await t.mutation(
      api.mcpBrokerCapability.callForCapability,
      call(capability, "create_issue", { title: "Fix" }),
    );
    await t.run(async (ctx) => {
      await ctx.db.patch(asked.call_id, { expires_at: Date.now() - 1 });
    });
    expect(
      (
        await t.query(api.mcpBrokerCapability.statusForCapability, {
          capability,
          call_id: asked.call_id,
        })
      ).state,
    ).toBe("settled_expired");
    const decided = await owner.mutation(api.mcpBroker.decideToolCall, {
      call_id: asked.call_id,
      decision: "approve",
      call_digest: asked.call_digest,
    });
    expect(decided.refused).toBe("approval_expired");
    expect(upstreamCalls).toHaveLength(0);
  });

  test("another session or another user cannot read or approve the call", async () => {
    const { t, ids, mint } = await setup();
    const { capability } = await mint("session-a");
    const asked = await t.mutation(
      api.mcpBrokerCapability.callForCapability,
      call(capability, "create_issue", { title: "Fix" }),
    );
    const sibling = await mint("session-b");
    await expect(
      t.query(api.mcpBrokerCapability.statusForCapability, {
        capability: sibling.capability,
        call_id: asked.call_id,
      }),
    ).rejects.toThrow(/another session/);
    await expect(
      t.mutation(api.mcpBrokerCapability.mintCapability, {
        api_token: OTHER_API_TOKEN,
        session_id: "session-x",
        team_id: ids.team,
      }),
    ).rejects.toThrow();
    await expect(
      asUser(t, ids.other).mutation(api.mcpBroker.decideToolCall, {
        call_id: asked.call_id,
        decision: "approve",
        call_digest: asked.call_digest,
      }),
    ).rejects.toThrow(/Forbidden/);
    expect(upstreamCalls).toHaveLength(0);
  });

  test("a new capability for the same session revokes the earlier one", async () => {
    const { t, mint } = await setup();
    const first = await mint("session-a");
    await mint("session-a");
    await expect(
      t.query(api.mcpBrokerCapability.connectionsForCapability, {
        capability: first.capability,
      }),
    ).rejects.toThrow(/revoked/);
  });

  test("an upstream host that resolves inside the network is refused before any request", async () => {
    const { t, mint, settle } = await setup();
    resolvedAddress = "10.0.0.5";
    const { capability } = await mint("session-a");
    const asked = await t.mutation(
      api.mcpBrokerCapability.callForCapability,
      call(capability, "list_issues", {}),
    );
    await settle();
    const status = await t.query(api.mcpBrokerCapability.statusForCapability, {
      capability,
      call_id: asked.call_id,
    });
    expect(status.state).toBe("settled_error");
    expect(status.error_message).toMatch(/not reachable/);
    expect(upstreamCalls).toHaveLength(0);
  });

  test("a private endpoint cannot be configured", async () => {
    const { owner, ids } = await setup();
    for (const endpoint_url of [
      "https://10.0.0.5/mcp",
      "https://169.254.169.254/latest",
      "http://mcp.example.com/mcp",
      "https://user:pw@mcp.example.com/mcp",
    ])
      await expect(
        owner.mutation(api.mcpBroker.configureConnection, {
          team_id: ids.team,
          connector_id: "other",
          endpoint_url,
          read_allowlist: [],
        }),
      ).rejects.toThrow();
  });

  test("tool discovery goes through the broker", async () => {
    const { t, mint } = await setup();
    const { capability } = await mint("session-a");
    const listed = await t.action(api.mcpBrokerCapability.toolsForCapability, {
      capability,
      connector_id: "tracker",
    });
    expect(listed).toEqual({
      ok: true,
      tools: [{ name: "list_issues" }, { name: "create_issue" }],
    });
    expect(upstreamCalls[0]!.headers.authorization).toBe(
      `Bearer ${UPSTREAM_TOKEN}`,
    );
  });
});

import { describe, expect, test } from "bun:test";
import {
  BrokerRequestError,
  createBrokerClient,
  type BrokerPost,
} from "./broker-client.js";
import { brokerPost } from "./broker-command.js";

const CAP_A = `cmbk_${"a".repeat(43)}`;
const CAP_B = `cmbk_${"b".repeat(43)}`;

type Sent = {
  path: string;
  body: Record<string, unknown>;
  withApiToken: boolean;
};

function recorder(answers: ((sent: Sent) => unknown)[]) {
  const sent: Sent[] = [];
  const post: BrokerPost = async (path, body, opts) => {
    const entry = {
      path,
      body: structuredClone(body),
      withApiToken: opts.withApiToken,
    };
    sent.push(entry);
    const next = answers.shift();
    if (!next) throw new Error(`unplanned request to ${path}`);
    return next(entry);
  };
  return { sent, post };
}

describe("broker client", () => {
  test("mints one capability with the api token and sends only the capability after", async () => {
    let clock = 1_000;
    const { sent, post } = recorder([
      () => ({ capability: CAP_A, expires_at: 1_000 + 3_600_000 }),
      () => [],
      () => ({ ok: true, tools: [] }),
      () => ({ revoked: true }),
    ]);
    const client = createBrokerClient({
      post,
      sessionId: "session-a",
      teamId: "team-1",
      now: () => clock,
    });
    await client.connections();
    clock += 1_000;
    await client.tools("tracker");
    await client.close();
    expect(sent.map((s) => [s.path, s.withApiToken])).toEqual([
      ["/cli/mcp-broker/capability", true],
      ["/cli/mcp-broker/connections", false],
      ["/cli/mcp-broker/tools", false],
      ["/cli/mcp-broker/revoke", false],
    ]);
    expect(sent[0]!.body).toEqual({
      session_id: "session-a",
      team_id: "team-1",
    });
    expect(sent[1]!.body).toEqual({ capability: CAP_A });
  });

  test("renews a capability that is about to expire", async () => {
    let clock = 0;
    const { sent, post } = recorder([
      () => ({ capability: CAP_A, expires_at: 120_000 }),
      () => [],
      () => ({ capability: CAP_B, expires_at: 3_700_000 }),
      () => [],
    ]);
    const client = createBrokerClient({
      post,
      sessionId: "s",
      now: () => clock,
    });
    await client.connections();
    clock = 90_000;
    await client.connections();
    expect(sent[3]!.body).toEqual({ capability: CAP_B });
  });

  test("re-mints once when the server says the capability was revoked", async () => {
    const { sent, post } = recorder([
      () => ({ capability: CAP_A, expires_at: Date.now() + 3_600_000 }),
      () => {
        throw new BrokerRequestError("revoked", "capability_revoked");
      },
      () => ({ capability: CAP_B, expires_at: Date.now() + 3_600_000 }),
      () => [],
    ]);
    const client = createBrokerClient({ post, sessionId: "s" });
    expect(await client.connections()).toEqual([]);
    expect(sent.map((s) => s.path)).toEqual([
      "/cli/mcp-broker/capability",
      "/cli/mcp-broker/connections",
      "/cli/mcp-broker/capability",
      "/cli/mcp-broker/connections",
    ]);
  });

  test("other refusals are not retried", async () => {
    const { post } = recorder([
      () => ({ capability: CAP_A, expires_at: Date.now() + 3_600_000 }),
      () => {
        throw new BrokerRequestError("Forbidden", "forbidden");
      },
    ]);
    const client = createBrokerClient({ post, sessionId: "s" });
    await expect(client.status("call-1")).rejects.toThrow("Forbidden");
  });

  test("a malformed capability answer fails closed", async () => {
    const { post } = recorder([() => ({ capability: "abc", expires_at: 1 })]);
    const client = createBrokerClient({ post, sessionId: "s" });
    await expect(client.connections()).rejects.toThrow(/no capability/);
  });
});

describe("concurrent startup", () => {
  test("parallel first requests share one minted capability", async () => {
    let mints = 0;
    let release!: () => void;
    const gate = new Promise<void>((done) => (release = done));
    const sent: Sent[] = [];
    const post: BrokerPost = async (path, body, opts) => {
      sent.push({
        path,
        body: structuredClone(body),
        withApiToken: opts.withApiToken,
      });
      if (path.endsWith("/capability")) {
        mints += 1;
        await gate;
        return { capability: CAP_A, expires_at: Date.now() + 3_600_000 };
      }
      return [];
    };
    const client = createBrokerClient({ post, sessionId: "s" });
    const both = Promise.all([
      client.connections(),
      client.connections(),
      client.tools("t"),
    ]);
    release();
    await both;
    expect(mints).toBe(1);
    expect(
      sent
        .filter((s) => !s.withApiToken)
        .every((s) => s.body.capability === CAP_A),
    ).toBe(true);
  });
});

describe("brokerPost", () => {
  test("puts the api token only on requests that ask for it and maps refusals to codes", async () => {
    const bodies: unknown[] = [];
    const fake = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return bodies.length === 1
        ? new Response(JSON.stringify({ capability: CAP_A }), { status: 200 })
        : new Response(
            JSON.stringify({ error: "expired", code: "capability_expired" }),
            { status: 401 },
          );
    }) as any;
    const post = brokerPost(
      {
        getCliEndpoint: () => ({
          siteUrl: "https://x.test",
          apiToken: "tok-1",
        }),
      },
      fake,
    );
    await post(
      "/cli/mcp-broker/capability",
      { session_id: "s" },
      { withApiToken: true },
    );
    const refused = await post(
      "/cli/mcp-broker/status",
      { capability: CAP_A },
      { withApiToken: false },
    ).catch((error) => error);
    expect(bodies).toEqual([
      { api_token: "tok-1", session_id: "s" },
      { capability: CAP_A },
    ]);
    expect(refused).toBeInstanceOf(BrokerRequestError);
    expect((refused as BrokerRequestError).code).toBe("capability_expired");
  });
});

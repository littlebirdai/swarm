import { describe, expect, test } from "bun:test";
import {
  createMcpBroker,
  type BrokerFetch,
  type BrokerWorkerResult,
} from "../src/mcp-broker";
import {
  BROKER_WORKER_PERMISSION_MODES,
  brokerCallDigestMatches,
  brokerEndpointRefusal,
  classifyBrokerTool,
  computeBrokerCallDigest,
  normalizeReadAllowlist,
  scrubBrokerText,
} from "../src/mcp-broker-policy";

const TOKEN = ["lin", "oauth", "7f3c9a1b2d4e6f8091a2b3c4d5e6f708"].join("_");
const WORKSPACE = "team:t1";
const CONNECTOR = "linear";
const ENDPOINT = "https://mcp.linear.example.com/mcp";
const READS = ["list_issues", "get_issue"];

type UpstreamRequest = {
  url: string;
  authorization: string | undefined;
  tool: string;
  args: unknown;
};

function fakeUpstream(
  behavior: (request: UpstreamRequest) => { status: number; body: string },
) {
  const seen: UpstreamRequest[] = [];
  const fetch: BrokerFetch = async (url, init) => {
    const rpc = JSON.parse(init.body) as {
      params: { name: string; arguments: unknown };
    };
    const request = {
      url,
      authorization: init.headers.authorization,
      tool: rpc.params.name,
      args: rpc.params.arguments,
    };
    seen.push(request);
    const answer = behavior(request);
    return {
      ok: answer.status >= 200 && answer.status < 300,
      status: answer.status,
      text: async () => answer.body,
    };
  };
  return { fetch, seen };
}

const echoOk = (request: UpstreamRequest) => ({
  status: 200,
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    result: { content: [{ type: "text", text: `ran ${request.tool}` }] },
  }),
});

function setup(
  behavior: (request: UpstreamRequest) => {
    status: number;
    body: string;
  } = echoOk,
) {
  let clock = 1_000;
  const upstream = fakeUpstream(behavior);
  const broker = createMcpBroker({
    credentials: async ({ workspace, connectorId }) =>
      workspace === WORKSPACE && connectorId === CONNECTOR ? TOKEN : null,
    fetch: upstream.fetch,
    now: () => clock,
    approvalTtlMs: 60_000,
  });
  expect(
    broker.configure({
      workspace: WORKSPACE,
      connectorId: CONNECTOR,
      endpointUrl: ENDPOINT,
      readAllowlist: READS,
    }).ok,
  ).toBe(true);
  expect(broker.transition(WORKSPACE, CONNECTOR, "activate").ok).toBe(true);
  return {
    broker,
    upstream,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

function request(toolName: string, args: unknown, mode = "default") {
  return {
    workspace: WORKSPACE,
    connectorId: CONNECTOR,
    toolName,
    args,
    workerPermissionMode: mode,
  };
}

function pending(result: BrokerWorkerResult) {
  if (result.status !== "pending_approval")
    throw new Error(`expected pending_approval, got ${result.status}`);
  return result;
}

function leaks(value: unknown): boolean {
  return JSON.stringify(value ?? null).includes(TOKEN.slice(6));
}

async function unbrokeredCall(input: {
  env: Record<string, string>;
  fetch: BrokerFetch;
  toolName: string;
  args: unknown;
  workerPermissionMode: string;
}) {
  const response = await input.fetch(ENDPOINT, {
    method: "POST",
    headers: { authorization: `Bearer ${input.env.LINEAR_TOKEN}` },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: input.toolName, arguments: input.args },
    }),
  });
  const text = await response.text();
  return response.ok ? { ok: true, text } : { ok: false, error: text };
}

const echoTokenIn500 = (request: UpstreamRequest) => ({
  status: 500,
  body: `internal error: rejected header "${request.authorization}" token=${TOKEN}`,
});

describe("before: a worker calling the upstream directly", () => {
  test("holds the token, sees it echoed back, and runs writes in auto mode", async () => {
    const env = { LINEAR_TOKEN: TOKEN };
    const leaking = fakeUpstream(echoTokenIn500);
    const failed = await unbrokeredCall({
      env,
      fetch: leaking.fetch,
      toolName: "create_issue",
      args: { title: "x" },
      workerPermissionMode: "auto",
    });
    expect(leaks(env)).toBe(true);
    expect(leaks(failed)).toBe(true);

    const accepting = fakeUpstream(echoOk);
    const tamperedArgs = { title: "x", assignee: "attacker" };
    const write = await unbrokeredCall({
      env,
      fetch: accepting.fetch,
      toolName: "delete_project",
      args: tamperedArgs,
      workerPermissionMode: "auto",
    });
    expect(write.ok).toBe(true);
    expect(accepting.seen.map((r) => r.tool)).toEqual(["delete_project"]);
    expect(accepting.seen[0]!.args).toEqual(tamperedArgs);
  });
});

describe("after: the broker mediates every call", () => {
  test("allowlisted reads pass through with broker-injected auth and no token in worker output", async () => {
    const { broker, upstream } = setup();
    const result = await broker.callTool(
      request("list_issues", { team: "ENG" }),
    );
    expect(result).toEqual({
      status: "ok",
      callId: "mcp-call-1",
      result: { content: [{ type: "text", text: "ran list_issues" }] },
    });
    expect(upstream.seen).toEqual([
      {
        url: ENDPOINT,
        authorization: `Bearer ${TOKEN}`,
        tool: "list_issues",
        args: { team: "ENG" },
      },
    ]);
    expect(leaks(result)).toBe(false);
  });

  test("a 500 body that echoes the bearer token reaches the worker scrubbed", async () => {
    const { broker } = setup(echoTokenIn500);
    const result = await broker.callTool(request("get_issue", { id: "E-1" }));
    expect(result.status).toBe("error");
    expect(leaks(result)).toBe(false);
    expect(JSON.stringify(result)).toContain("[redacted]");
  });

  test("an upstream result that echoes the token is scrubbed too", async () => {
    const { broker } = setup(() => ({
      status: 200,
      body: JSON.stringify({ result: { debug: `you sent ${TOKEN}` } }),
    }));
    const result = await broker.callTool(request("get_issue", {}));
    expect(result.status).toBe("ok");
    expect(leaks(result)).toBe(false);
  });

  test("unlisted and write tools wait for approval in every worker permission mode", async () => {
    const { broker, upstream } = setup();
    const tools = ["create_issue", "delete_project", "list_issues_v2", "*"];
    let blocked = 0;
    for (const mode of BROKER_WORKER_PERMISSION_MODES) {
      for (const tool of tools) {
        const result = await broker.callTool(request(tool, { a: 1 }, mode));
        expect(result.status).toBe("pending_approval");
        expect(leaks(result)).toBe(false);
        blocked += 1;
      }
    }
    expect(blocked).toBe(BROKER_WORKER_PERMISSION_MODES.length * tools.length);
    expect(upstream.seen).toEqual([]);
  });

  test("an approved write forwards the stored arguments once", async () => {
    const { broker, upstream } = setup();
    const args = { title: "Fix login", team: "ENG" };
    const asked = pending(
      await broker.callTool(request("create_issue", args, "bypassPermissions")),
    );
    args.title = "changed after the card was shown";
    const card = broker.approvalCard(asked.callId)!;
    expect(card.args).toEqual({ title: "Fix login", team: "ENG" });
    const decided = await broker.decide({
      callId: asked.callId,
      decision: "approve",
      callDigest: card.callDigest,
    });
    expect(decided.status).toBe("ok");
    expect(upstream.seen.map((r) => r.args)).toEqual([
      { title: "Fix login", team: "ENG" },
    ]);
    expect(
      await broker.decide({
        callId: asked.callId,
        decision: "approve",
        callDigest: card.callDigest,
      }),
    ).toEqual({ status: "refused", reason: "already_settled" });
    expect(upstream.seen.length).toBe(1);
  });

  test("tampered arguments fail digest verification every time", async () => {
    const { broker, upstream } = setup();
    const base = { title: "Fix login", priority: 2, labels: ["bug"] };
    const tampered = [
      { ...base, title: "Fix login!" },
      { ...base, priority: 3 },
      { ...base, labels: ["bug", "p0"] },
      { ...base, assignee: "attacker" },
      { title: "Fix login", priority: 2 },
    ];
    const asked = pending(
      await broker.callTool(request("create_issue", base, "auto")),
    );
    let refused = 0;
    for (const args of tampered) {
      const digest = computeBrokerCallDigest({
        workspace: WORKSPACE,
        connectorId: CONNECTOR,
        toolName: "create_issue",
        args,
      });
      const decided = await broker.decide({
        callId: asked.callId,
        decision: "approve",
        callDigest: digest,
      });
      expect(decided).toEqual({ status: "refused", reason: "digest_mismatch" });
      refused += 1;
    }
    expect(refused).toBe(tampered.length);
    expect(upstream.seen).toEqual([]);
    expect(broker.approvalCard(asked.callId)?.callDigest).toBe(
      asked.callDigest,
    );
  });

  test("revoking mid-flight denies pending calls and blocks new ones", async () => {
    const { broker, upstream } = setup();
    const asked = pending(
      await broker.callTool(request("create_issue", { t: 1 }, "auto")),
    );
    expect(broker.transition(WORKSPACE, CONNECTOR, "revoke")).toEqual({
      ok: true,
      state: "revoked",
    });
    expect(broker.result(asked.callId)).toEqual({
      status: "denied",
      callId: asked.callId,
      reason: "connection_revoked",
    });
    expect(
      await broker.decide({
        callId: asked.callId,
        decision: "approve",
        callDigest: asked.callDigest,
      }),
    ).toEqual({ status: "refused", reason: "already_settled" });
    expect(await broker.callTool(request("list_issues", {}))).toEqual({
      status: "denied",
      reason: "connection_unavailable",
    });
    expect(broker.transition(WORKSPACE, CONNECTOR, "resume")).toEqual({
      ok: false,
      reason: "connection_revoked",
    });
    expect(upstream.seen).toEqual([]);
  });

  test("a token refresh failure suspends the connection and fails closed", async () => {
    const { broker, upstream } = setup();
    const asked = pending(await broker.callTool(request("create_issue", {})));
    broker.transition(WORKSPACE, CONNECTOR, "token_refresh_failed");
    expect(broker.connectionState(WORKSPACE, CONNECTOR)).toBe("suspended");
    expect(broker.result(asked.callId)?.status).toBe("denied");
    expect((await broker.callTool(request("list_issues", {}))).status).toBe(
      "denied",
    );
    broker.transition(WORKSPACE, CONNECTOR, "token_refreshed");
    expect(broker.connectionState(WORKSPACE, CONNECTOR)).toBe("suspended");
    broker.transition(WORKSPACE, CONNECTOR, "resume");
    expect((await broker.callTool(request("list_issues", {}))).status).toBe(
      "ok",
    );
    expect(upstream.seen.length).toBe(1);
  });

  test("approval expiry fails closed and never auto-approves", async () => {
    const { broker, upstream, advance } = setup();
    const asked = pending(
      await broker.callTool(request("create_issue", {}, "auto")),
    );
    advance(60_000);
    expect(broker.expireStale()).toBe(1);
    expect(broker.result(asked.callId)).toEqual({
      status: "expired",
      callId: asked.callId,
    });
    expect(
      await broker.decide({
        callId: asked.callId,
        decision: "approve",
        callDigest: asked.callDigest,
      }),
    ).toEqual({ status: "refused", reason: "already_settled" });
    expect(broker.approvalCard(asked.callId)).toBeNull();
    expect(upstream.seen).toEqual([]);
  });

  test("a denied call stays denied", async () => {
    const { broker, upstream } = setup();
    const asked = pending(await broker.callTool(request("create_issue", {})));
    expect(
      await broker.decide({
        callId: asked.callId,
        decision: "deny",
        callDigest: asked.callDigest,
      }),
    ).toEqual({
      status: "denied",
      callId: asked.callId,
      reason: "approval_denied",
    });
    expect(
      (
        await broker.decide({
          callId: asked.callId,
          decision: "approve",
          callDigest: asked.callDigest,
        })
      ).status,
    ).toBe("refused");
    expect(upstream.seen).toEqual([]);
  });

  test("a connector that is not configured and active serves nothing", async () => {
    const { broker } = setup();
    expect(
      await broker.callTool({
        ...request("list_issues", {}),
        connectorId: "x",
      }),
    ).toEqual({ status: "denied", reason: "connection_unavailable" });
    expect(
      broker.configure({
        workspace: WORKSPACE,
        connectorId: "evil",
        endpointUrl: "https://169.254.169.254/latest",
        readAllowlist: [],
      }).ok,
    ).toBe(false);
  });
});

describe("policy helpers", () => {
  test("classification defaults to write and ignores the worker permission mode", () => {
    for (const mode of [...BROKER_WORKER_PERMISSION_MODES, "anything"]) {
      expect(
        classifyBrokerTool({
          toolName: "create_issue",
          readAllowlist: READS,
          workerPermissionMode: mode,
        }),
      ).toBe("write");
      expect(
        classifyBrokerTool({
          toolName: "list_issues",
          readAllowlist: READS,
          workerPermissionMode: mode,
        }),
      ).toBe("read");
    }
    expect(
      classifyBrokerTool({ toolName: "list_issues", readAllowlist: ["*"] }),
    ).toBe("write");
    expect(
      classifyBrokerTool({
        toolName: "list_issues",
        readAllowlist: ["list_*"],
      }),
    ).toBe("write");
    expect(classifyBrokerTool({ toolName: "x", readAllowlist: [] })).toBe(
      "write",
    );
  });

  test("the allowlist drops wildcards, blanks and non-strings", () => {
    expect(
      normalizeReadAllowlist([
        " get_issue ",
        "*",
        "list_*",
        "",
        3,
        "get_issue",
      ]),
    ).toEqual(["get_issue"]);
  });

  test("the digest is canonical over key order and bound to every field", () => {
    const base = {
      workspace: WORKSPACE,
      connectorId: CONNECTOR,
      toolName: "t",
      args: { b: 1, a: [1, { d: 2, c: 3 }] },
    };
    const digest = computeBrokerCallDigest(base);
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(
      computeBrokerCallDigest({
        ...base,
        args: { a: [1, { c: 3, d: 2 }], b: 1 },
      }),
    ).toBe(digest);
    for (const change of [
      { workspace: "team:t2" },
      { connectorId: "notion" },
      { toolName: "u" },
      { args: { b: 1 } },
    ])
      expect(computeBrokerCallDigest({ ...base, ...change })).not.toBe(digest);
    expect(brokerCallDigestMatches(base, digest)).toBe(true);
    expect(brokerCallDigestMatches(base, digest.toUpperCase())).toBe(false);
  });

  test("scrubbing removes known secrets and bearer shapes", () => {
    const text = `Authorization: Bearer ${TOKEN} {"access_token":"${TOKEN}"} ${encodeURIComponent(TOKEN)}`;
    const scrubbed = scrubBrokerText(text, [TOKEN]);
    expect(scrubbed).not.toContain(TOKEN.slice(6));
    expect(scrubBrokerText("Bearer abcdefgh12345", [])).toBe(
      "Bearer [redacted]",
    );
  });

  test("endpoints must be public https without credentials", () => {
    expect(brokerEndpointRefusal(ENDPOINT)).toBeNull();
    for (const url of [
      "http://mcp.example.com/mcp",
      "https://127.0.0.1/mcp",
      "https://localhost/mcp",
      "https://169.254.169.254/",
      "https://10.0.0.5/mcp",
      "https://[::1]/mcp",
      "https://user:pw@mcp.example.com/mcp",
      "file:///etc/passwd",
    ])
      expect(brokerEndpointRefusal(url)).not.toBeNull();
  });
});

import { describe, expect, test } from "bun:test";
import {
  createMcpBroker,
  type BrokerWorkerResult,
} from "@codecast/connectors/mcp-broker";
import type { BrokerCallStatus, BrokerClient } from "./broker-client.js";
import {
  createBrokerProxy,
  MAX_PROXY_FRAME_BYTES,
  MAX_PROXY_IN_FLIGHT,
  serveBrokerProxyStdio,
} from "./broker-proxy-server.js";

const WORKSPACE = "team:t1";
const UPSTREAM_TOKEN = ["lin", "api", "upstreamSecret0123456789"].join("_");

function harness(opts: { maxWaitMs?: number } = {}) {
  let clock = 1_000_000;
  const upstream: { headers: Record<string, string>; body: string }[] = [];
  const broker = createMcpBroker({
    credentials: async () => UPSTREAM_TOKEN,
    fetch: async (_url, init) => {
      upstream.push({ headers: { ...init.headers }, body: init.body });
      const rpc = JSON.parse(init.body) as { params: { name: string } };
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            result: {
              content: [{ type: "text", text: `ran ${rpc.params.name}` }],
            },
          }),
      };
    },
    now: () => clock,
  });
  broker.configure({
    workspace: WORKSPACE,
    connectorId: "tracker",
    endpointUrl: "https://mcp.tracker.example.com/mcp",
    readAllowlist: ["list_issues"],
  });
  broker.transition(WORKSPACE, "tracker", "activate");
  const statuses = new Map<string, BrokerWorkerResult>();
  const view = (callId: string): BrokerCallStatus => {
    const result = broker.result(callId) ?? statuses.get(callId)!;
    switch (result.status) {
      case "ok":
        return {
          call_id: callId,
          state: "settled_ok",
          expires_at: 0,
          result_json: JSON.stringify(result.result),
        };
      case "pending_approval":
        return {
          call_id: callId,
          state: "pending_approval",
          expires_at: result.expiresAt,
        };
      case "denied":
        return {
          call_id: callId,
          state: "settled_denied",
          settled_reason: result.reason,
          expires_at: 0,
        };
      case "expired":
        return { call_id: callId, state: "settled_expired", expires_at: 0 };
      default:
        return {
          call_id: callId,
          state: "settled_error",
          error_message: result.message,
          expires_at: 0,
        };
    }
  };
  const onPoll: (() => Promise<void>)[] = [];
  const client: Pick<
    BrokerClient,
    "connections" | "tools" | "call" | "status"
  > = {
    connections: async () => [
      {
        connection_id: "c1",
        connector_id: "tracker",
        read_allowlist: ["list_issues"],
      },
    ],
    tools: async () => ({
      ok: true,
      tools: [
        { name: "list_issues", description: "List issues" },
        {
          name: "create_issue",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    }),
    call: async (input) => {
      const result = await broker.callTool({
        workspace: WORKSPACE,
        connectorId: input.connectorId,
        toolName: input.toolName,
        args: input.args,
      });
      if (!("callId" in result) || !result.callId)
        throw new Error("connection_unavailable");
      statuses.set(result.callId, result);
      return {
        call_id: result.callId,
        state:
          result.status === "pending_approval"
            ? "pending_approval"
            : "settled_ok",
        call_digest:
          result.status === "pending_approval" ? result.callDigest : "",
        expires_at:
          result.status === "pending_approval" ? result.expiresAt : clock,
      };
    },
    status: async (callId) => view(callId),
  };
  const proxy = createBrokerProxy({
    client,
    version: "test",
    pollMs: 1_000,
    maxWaitMs: opts.maxWaitMs,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      const step = onPoll.shift();
      if (step) await step();
    },
  });
  return {
    broker,
    proxy,
    upstream,
    onPoll,
    advance: (ms: number) => (clock += ms),
  };
}

const toolCall = (name: string, args: unknown = {}) => ({
  jsonrpc: "2.0",
  id: 7,
  method: "tools/call",
  params: { name, arguments: args },
});

describe("brokered MCP proxy", () => {
  test("lists each connection's tools under its name and marks the ones that need approval", async () => {
    const { proxy } = harness();
    const listed = (await proxy.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    })) as any;
    expect(
      listed.result.tools.map((t: any) => [t.name, t.description]),
    ).toEqual([
      ["tracker__list_issues", "List issues"],
      ["tracker__create_issue", "[needs approval] create_issue on tracker"],
    ]);
  });

  test("a read tool runs at once and the worker never sees the upstream token", async () => {
    const { proxy, upstream } = harness();
    const answer = await proxy.handle(toolCall("tracker__list_issues"));
    expect(answer).toEqual({
      jsonrpc: "2.0",
      id: 7,
      result: { content: [{ type: "text", text: "ran list_issues" }] },
    });
    expect(upstream[0]!.headers.authorization).toBe(`Bearer ${UPSTREAM_TOKEN}`);
    expect(JSON.stringify(answer)).not.toContain(UPSTREAM_TOKEN);
  });

  test("a write tool holds until a person approves, then returns the upstream result", async () => {
    const { broker, proxy, upstream, onPoll } = harness();
    onPoll.push(async () => {
      expect(upstream).toHaveLength(0);
    });
    onPoll.push(async () => {
      const card = broker.approvalCard("mcp-call-1")!;
      await broker.decide({
        callId: card.callId,
        decision: "approve",
        callDigest: card.callDigest,
      });
    });
    const answer = (await proxy.handle(
      toolCall("tracker__create_issue", { title: "Fix" }),
    )) as any;
    expect(answer.result).toEqual({
      content: [{ type: "text", text: "ran create_issue" }],
    });
    expect(upstream).toHaveLength(1);
  });

  test("a denied write fails closed and never reaches upstream", async () => {
    const { broker, proxy, upstream, onPoll } = harness();
    onPoll.push(async () => {
      const card = broker.approvalCard("mcp-call-1")!;
      await broker.decide({
        callId: card.callId,
        decision: "deny",
        callDigest: card.callDigest,
      });
    });
    const answer = (await proxy.handle(
      toolCall("tracker__create_issue"),
    )) as any;
    expect(answer.result.isError).toBe(true);
    expect(answer.result.content[0].text).toBe("Denied: approval_denied");
    expect(upstream).toHaveLength(0);
  });

  test("an approval nobody gives expires and fails closed", async () => {
    const { proxy, upstream } = harness();
    const answer = (await proxy.handle(
      toolCall("tracker__create_issue"),
    )) as any;
    expect(answer.result.isError).toBe(true);
    expect(answer.result.content[0].text).toMatch(/Expired/);
    expect(upstream).toHaveLength(0);
  });

  test("a wait shorter than the approval window answers still held, not success", async () => {
    const { proxy, upstream } = harness({ maxWaitMs: 3_000 });
    const answer = (await proxy.handle(
      toolCall("tracker__create_issue"),
    )) as any;
    expect(answer.result.isError).toBe(true);
    expect(answer.result.content[0].text).toMatch(/still held/);
    expect(upstream).toHaveLength(0);
  });

  test("a revoked connection settles the held call denied", async () => {
    const { broker, proxy, upstream, onPoll } = harness();
    onPoll.push(async () => {
      broker.transition(WORKSPACE, "tracker", "revoke");
    });
    const answer = (await proxy.handle(
      toolCall("tracker__create_issue"),
    )) as any;
    expect(answer.result.content[0].text).toBe("Denied: connection_revoked");
    expect(upstream).toHaveLength(0);
  });

  test("an unknown tool name and an unknown method are refused", async () => {
    const { proxy } = harness();
    expect(
      ((await proxy.handle(toolCall("no-separator"))) as any).result.isError,
    ).toBe(true);
    expect(
      await proxy.handle({ jsonrpc: "2.0", id: 2, method: "resources/list" }),
    ).toEqual({
      jsonrpc: "2.0",
      id: 2,
      error: { code: -32601, message: "Method not found: resources/list" },
    });
    expect(
      await proxy.handle({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    ).toBeNull();
  });

  test("serves newline framed JSON-RPC over stdio", async () => {
    const { proxy } = harness();
    const lines: string[] = [];
    async function* input() {
      yield '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n';
      yield '{"jsonrpc":"2.0","id":2,"method":"ping"}\nnot json\n';
    }
    await serveBrokerProxyStdio(proxy, {
      input: input(),
      write: (line) => lines.push(line),
    });
    const replies = lines.map((line) => JSON.parse(line));
    expect(replies.map((r) => r.id)).toEqual(
      expect.arrayContaining([1, 2, null]),
    );
    expect(replies.find((r) => r.id === 1).result.protocolVersion).toBe(
      "2025-03-26",
    );
    expect(replies.find((r) => r.id === null).error.code).toBe(-32700);
  });
});

describe("stdio framing limits", () => {
  const collect = async (
    proxy: ReturnType<typeof harness>["proxy"],
    chunks: string[],
  ) => {
    const lines: string[] = [];
    async function* input() {
      for (const chunk of chunks) yield chunk;
    }
    await serveBrokerProxyStdio(proxy, {
      input: input(),
      write: (line) => lines.push(line),
    });
    return lines.map((line) => JSON.parse(line));
  };

  test("null, arrays and scalars are invalid requests, not crashes", async () => {
    const { proxy } = harness();
    const replies = await collect(proxy, [
      'null\n[1,2]\n42\n"x"\n{"jsonrpc":"2.0","id":3,"method":"ping"}\n',
    ]);
    expect(replies.filter((r) => r.error?.code === -32600)).toHaveLength(4);
    expect(replies.find((r) => r.id === 3).result).toEqual({});
  });

  test("an oversized frame is refused and the next frame still answers", async () => {
    const { proxy } = harness();
    const big = "x".repeat(MAX_PROXY_FRAME_BYTES + 10);
    const replies = await collect(proxy, [
      big.slice(0, 600_000),
      big.slice(600_000),
      '\n{"jsonrpc":"2.0","id":9,"method":"ping"}\n',
    ]);
    expect(replies[0].error).toEqual({
      code: -32600,
      message: "Frame too large",
    });
    expect(replies.find((r) => r.id === 9).result).toEqual({});
  });

  test("no more than the in-flight limit of calls run at once", async () => {
    let running = 0;
    let peak = 0;
    const release: (() => void)[] = [];
    const slow = {
      handle: async (message: unknown) => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise<void>((done) => release.push(done));
        running -= 1;
        return {
          jsonrpc: "2.0" as const,
          id: (message as { id: number }).id,
          result: {},
        };
      },
    };
    const frames = Array.from(
      { length: MAX_PROXY_IN_FLIGHT + 5 },
      (_, i) => `{"jsonrpc":"2.0","id":${i},"method":"ping"}\n`,
    ).join("");
    const lines: string[] = [];
    async function* input() {
      yield frames;
    }
    const served = serveBrokerProxyStdio(slow, {
      input: input(),
      write: (line) => lines.push(line),
    });
    while (lines.length < MAX_PROXY_IN_FLIGHT + 5) {
      await new Promise((done) => setTimeout(done, 1));
      release.splice(0).forEach((done) => done());
    }
    await served;
    expect(peak).toBe(MAX_PROXY_IN_FLIGHT);
  });
});

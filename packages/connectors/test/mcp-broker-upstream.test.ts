import { describe, expect, test } from "bun:test";
import {
  brokerProxyToolName,
  brokerUpstreamRequest,
  brokerUpstreamTools,
  isBrokerCapability,
  MAX_BROKER_RESULT_BYTES,
  parseBrokerUpstreamReply,
  splitBrokerProxyToolName,
} from "../src/mcp-broker-upstream";

const TOKEN = ["sntrys", "secretValue0123456789"].join("_");
const json = (body: unknown, status = 200) => ({
  status,
  contentType: "application/json",
  text: JSON.stringify(body),
});

describe("upstream request", () => {
  test("carries the credential as a bearer header and refuses redirects", () => {
    const request = brokerUpstreamRequest({
      method: "tools/call",
      params: { name: "x", arguments: {} },
      id: "c1",
      token: TOKEN,
    });
    expect(request.redirect).toBe("manual");
    expect(request.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(request.body)).toEqual({
      jsonrpc: "2.0",
      id: "c1",
      method: "tools/call",
      params: { name: "x", arguments: {} },
    });
  });

  test("sends no authorization header without a credential", () => {
    const request = brokerUpstreamRequest({
      method: "tools/list",
      params: {},
      id: "l",
      token: "",
    });
    expect("authorization" in request.headers).toBe(false);
  });
});

describe("upstream reply", () => {
  test("returns the result with the credential scrubbed", () => {
    expect(
      parseBrokerUpstreamReply(
        json({ result: { text: `token ${TOKEN}`, access_token: TOKEN } }),
        [TOKEN],
      ),
    ).toEqual({
      ok: true,
      result: { text: "token [redacted]", access_token: "[redacted]" },
    });
  });

  test("reads the last data line of an event stream", () => {
    expect(
      parseBrokerUpstreamReply(
        {
          status: 200,
          contentType: "text/event-stream",
          text: 'event: message\ndata: {"result":{"n":1}}\n\n',
        },
        [],
      ),
    ).toEqual({ ok: true, result: { n: 1 } });
  });

  const failures: [
    string,
    { status: number; contentType: string | null; text: string },
    RegExp,
  ][] = [
    [
      "a redirect",
      { status: 302, contentType: null, text: "" },
      /redirects are refused/,
    ],
    [
      "an http error echoing the token",
      { status: 401, contentType: null, text: `bad ${TOKEN}` },
      /401: bad \[redacted\]/,
    ],
    [
      "a JSON-RPC error",
      json({ error: { message: `no ${TOKEN}` } }),
      /upstream error: no \[redacted\]/,
    ],
    [
      "a reply that is not JSON",
      { status: 200, contentType: "application/json", text: "<html>" },
      /not JSON-RPC/,
    ],
    [
      "a reply over the size cap",
      {
        status: 200,
        contentType: "application/json",
        text: "x".repeat(MAX_BROKER_RESULT_BYTES + 1),
      },
      /too large/,
    ],
  ];
  for (const [what, reply, message] of failures)
    test(`fails closed on ${what}`, () => {
      const parsed = parseBrokerUpstreamReply(reply, [TOKEN]);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.message).toMatch(message);
        expect(parsed.message).not.toContain(TOKEN);
      }
    });
});

describe("proxy tool names and tools", () => {
  test("round trip a connector and tool name", () => {
    const name = brokerProxyToolName("linear", "create_issue");
    expect(name).toBe("linear__create_issue");
    expect(splitBrokerProxyToolName(name)).toEqual({
      connectorId: "linear",
      toolName: "create_issue",
    });
    expect(splitBrokerProxyToolName("__x")).toBeNull();
    expect(splitBrokerProxyToolName("linear__")).toBeNull();
  });

  test("keeps only well formed upstream tools", () => {
    expect(
      brokerUpstreamTools({
        tools: [
          { name: "a", description: "A", inputSchema: { type: "object" } },
          { name: "" },
          { description: "no name" },
          "junk",
        ],
      }),
    ).toEqual([
      { name: "a", description: "A", inputSchema: { type: "object" } },
    ]);
    expect(brokerUpstreamTools(null)).toEqual([]);
  });

  test("recognises only well formed capabilities", () => {
    expect(isBrokerCapability(`cmbk_${"a".repeat(43)}`)).toBe(true);
    expect(isBrokerCapability("cmbk_short")).toBe(false);
    expect(isBrokerCapability(`cmcp_${"a".repeat(43)}`)).toBe(false);
  });
});

describe("base64 forms of the credential", () => {
  test("are scrubbed from results and errors", () => {
    const encoded = btoa(TOKEN);
    const bearer = btoa(`Bearer ${TOKEN}`);
    const basic = btoa(`:${TOKEN}`);
    const parsed = parseBrokerUpstreamReply(
      json({
        result: {
          a: encoded,
          b: `x ${bearer} y`,
          c: basic.replace(/=+$/u, ""),
        },
      }),
      [TOKEN],
    );
    expect(JSON.stringify(parsed)).not.toContain(encoded);
    expect(JSON.stringify(parsed)).not.toContain(bearer);
    expect(JSON.stringify(parsed)).not.toContain(basic.replace(/=+$/u, ""));
  });
});

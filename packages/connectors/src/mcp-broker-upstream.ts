import { scrubBrokerText, scrubBrokerValue } from "./mcp-broker-policy";

export const BROKER_UPSTREAM_METHODS = ["tools/list", "tools/call"] as const;
export type BrokerUpstreamMethod = (typeof BROKER_UPSTREAM_METHODS)[number];

export const MAX_BROKER_RESULT_BYTES = 256 * 1024;
export const BROKER_PROXY_TOOL_SEPARATOR = "__";
export const BROKER_CAPABILITY_PREFIX = "cmbk_";
const CAPABILITY_PATTERN = /^cmbk_[A-Za-z0-9_-]{32,64}$/u;

export function isBrokerCapability(value: unknown): value is string {
  return typeof value === "string" && CAPABILITY_PATTERN.test(value);
}

export function brokerUpstreamRequest(input: {
  method: BrokerUpstreamMethod;
  params: Record<string, unknown>;
  id: string;
  token: string;
}): {
  method: "POST";
  redirect: "manual";
  headers: Record<string, string>;
  body: string;
} {
  return {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(input.token ? { authorization: `Bearer ${input.token}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: input.id,
      method: input.method,
      params: input.params,
    }),
  };
}

export type BrokerUpstreamReply =
  | { ok: true; result: unknown }
  | { ok: false; message: string };

function eventStreamPayload(text: string): string {
  const data = text
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter(Boolean);
  return data.at(-1) ?? "";
}

export function parseBrokerUpstreamReply(
  reply: { status: number; contentType: string | null; text: string },
  secrets: readonly string[],
): BrokerUpstreamReply {
  const fail = (message: string): BrokerUpstreamReply => ({
    ok: false,
    message: scrubBrokerText(message, secrets).slice(0, 2_000),
  });
  if (reply.status >= 300 && reply.status < 400)
    return fail(`upstream answered ${reply.status}: redirects are refused`);
  if (reply.status < 200 || reply.status >= 300)
    return fail(
      `upstream answered ${reply.status}: ${reply.text.slice(0, 500)}`,
    );
  if (new TextEncoder().encode(reply.text).length > MAX_BROKER_RESULT_BYTES)
    return fail("upstream reply is too large");
  const payload = reply.contentType?.includes("text/event-stream")
    ? eventStreamPayload(reply.text)
    : reply.text;
  let body: { result?: unknown; error?: { message?: unknown } };
  try {
    body = JSON.parse(payload) as typeof body;
  } catch {
    return fail("upstream reply is not JSON-RPC");
  }
  if (!body || typeof body !== "object")
    return fail("upstream reply is not JSON-RPC");
  if (body.error)
    return fail(`upstream error: ${String(body.error.message ?? "")}`);
  return { ok: true, result: scrubBrokerValue(body.result ?? null, secrets) };
}

export function brokerProxyToolName(connectorId: string, toolName: string) {
  return `${connectorId}${BROKER_PROXY_TOOL_SEPARATOR}${toolName}`;
}

export function splitBrokerProxyToolName(
  name: string,
): { connectorId: string; toolName: string } | null {
  const at = name.indexOf(BROKER_PROXY_TOOL_SEPARATOR);
  if (at <= 0) return null;
  const connectorId = name.slice(0, at);
  const toolName = name.slice(at + BROKER_PROXY_TOOL_SEPARATOR.length);
  return toolName ? { connectorId, toolName } : null;
}

export type BrokerUpstreamTool = {
  name: string;
  description?: string;
  inputSchema?: unknown;
};

export function brokerUpstreamTools(result: unknown): BrokerUpstreamTool[] {
  const tools = (result as { tools?: unknown } | null)?.tools;
  if (!Array.isArray(tools)) return [];
  return tools.flatMap((tool) => {
    if (!tool || typeof tool !== "object") return [];
    const row = tool as Record<string, unknown>;
    if (typeof row.name !== "string" || !row.name) return [];
    return [
      {
        name: row.name,
        ...(typeof row.description === "string"
          ? { description: row.description.slice(0, 2_000) }
          : {}),
        ...(row.inputSchema && typeof row.inputSchema === "object"
          ? { inputSchema: row.inputSchema }
          : {}),
      },
    ];
  });
}

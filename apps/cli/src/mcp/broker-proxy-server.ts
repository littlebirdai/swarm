import {
  brokerProxyToolName,
  splitBrokerProxyToolName,
} from "@codecast/connectors/mcp-broker-upstream";
import type {
  BrokerCallStatus,
  BrokerClient,
  BrokerConnection,
} from "./broker-client.js";

export const BROKER_PROXY_SERVER_NAME = "codecast-broker";
export const BROKER_PROXY_PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_POLL_MS = 1_000;
const DEFAULT_MAX_WAIT_MS = 15 * 60 * 1000;
const APPROVAL_LABEL = "[needs approval] ";
export const MAX_PROXY_FRAME_BYTES = 1024 * 1024;
export const MAX_PROXY_IN_FLIGHT = 8;

type JsonRpcId = string | number | null;
type JsonRpcRequest = {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: unknown;
  params?: unknown;
};
type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | {
      jsonrpc: "2.0";
      id: JsonRpcId;
      error: { code: number; message: string };
    };

export type ToolCallResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
  [key: string]: unknown;
};

export type BrokerProxyOptions = {
  client: Pick<BrokerClient, "connections" | "tools" | "call" | "status">;
  version: string;
  workerPermissionMode?: string;
  pollMs?: number;
  maxWaitMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

const SETTLED = new Set([
  "settled_ok",
  "settled_denied",
  "settled_error",
  "settled_expired",
]);

function textResult(text: string, isError = false): ToolCallResult {
  return { content: [{ type: "text", text }], ...(isError ? { isError } : {}) };
}

function settledResult(status: BrokerCallStatus): ToolCallResult {
  switch (status.state) {
    case "settled_ok": {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(status.result_json ?? "null");
      } catch {
        return textResult("The broker returned an unreadable result.", true);
      }
      const content = (parsed as { content?: unknown } | null)?.content;
      return Array.isArray(content)
        ? (parsed as ToolCallResult)
        : textResult(JSON.stringify(parsed));
    }
    case "settled_denied":
      return textResult(
        `Denied: ${status.settled_reason ?? "approval_denied"}`,
        true,
      );
    case "settled_expired":
      return textResult("Expired: nobody approved the call in time.", true);
    default:
      return textResult(
        `Upstream error: ${status.error_message ?? "unknown error"}`,
        true,
      );
  }
}

export function createBrokerProxy(options: BrokerProxyOptions) {
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  let connections: BrokerConnection[] = [];

  async function listTools() {
    connections = await options.client.connections();
    const tools = [];
    for (const connection of connections) {
      const listed = await options.client.tools(connection.connector_id);
      if (!listed.ok) continue;
      for (const tool of listed.tools) {
        const reads = connection.read_allowlist.includes(tool.name);
        tools.push({
          name: brokerProxyToolName(connection.connector_id, tool.name),
          description: `${reads ? "" : APPROVAL_LABEL}${tool.description ?? `${tool.name} on ${connection.connector_id}`}`,
          inputSchema: tool.inputSchema ?? { type: "object" },
        });
      }
    }
    return { tools };
  }

  async function waitForSettled(
    callId: string,
    expiresAt: number,
  ): Promise<BrokerCallStatus | null> {
    const deadline = Math.min(expiresAt, now() + maxWaitMs);
    for (;;) {
      const status = await options.client.status(callId);
      if (SETTLED.has(status.state)) return status;
      if (now() >= deadline) return null;
      await sleep(pollMs);
    }
  }

  async function callTool(params: unknown): Promise<ToolCallResult> {
    const { name, arguments: args } = (params ?? {}) as {
      name?: unknown;
      arguments?: unknown;
    };
    const split =
      typeof name === "string" ? splitBrokerProxyToolName(name) : null;
    if (!split) return textResult(`Unknown tool: ${String(name)}`, true);
    const ticket = await options.client.call({
      connectorId: split.connectorId,
      toolName: split.toolName,
      args: args ?? {},
      workerPermissionMode: options.workerPermissionMode,
    });
    const status = await waitForSettled(ticket.call_id, ticket.expires_at);
    if (!status)
      return textResult(
        `Waiting for approval: call ${ticket.call_id} is still held. A person approves it in codecast; then call the tool again.`,
        true,
      );
    return settledResult(status);
  }

  async function handle(raw: unknown): Promise<JsonRpcResponse | null> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      };
    const message = raw as JsonRpcRequest;
    const rawId = message.id;
    const id =
      typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
    const isNotification = rawId === undefined;
    const ok = (result: unknown): JsonRpcResponse => ({
      jsonrpc: "2.0",
      id,
      result,
    });
    const fail = (code: number, text: string): JsonRpcResponse => ({
      jsonrpc: "2.0",
      id,
      error: { code, message: text },
    });
    try {
      switch (message.method) {
        case "initialize": {
          const requested = (message.params as { protocolVersion?: unknown })
            ?.protocolVersion;
          return ok({
            protocolVersion:
              typeof requested === "string"
                ? requested
                : BROKER_PROXY_PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: {
              name: BROKER_PROXY_SERVER_NAME,
              version: options.version,
            },
          });
        }
        case "ping":
          return ok({});
        case "tools/list":
          return ok(await listTools());
        case "tools/call":
          return ok(await callTool(message.params));
        default:
          if (isNotification) return null;
          return fail(-32601, `Method not found: ${String(message.method)}`);
      }
    } catch (error) {
      if (isNotification) return null;
      const text = error instanceof Error ? error.message : String(error);
      return message.method === "tools/call"
        ? ok(textResult(`Broker refused the call: ${text}`, true))
        : fail(-32603, text);
    }
  }

  return { handle };
}

export type BrokerProxy = ReturnType<typeof createBrokerProxy>;

export async function serveBrokerProxyStdio(
  proxy: BrokerProxy,
  io: {
    input: AsyncIterable<Uint8Array | string>;
    write: (line: string) => void;
  },
): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  let dropping = false;
  const pending = new Set<Promise<void>>();
  const refuse = (code: number, message: string) =>
    io.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code, message } })}\n`,
    );
  const answer = async (line: string) => {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      refuse(-32700, "Parse error");
      return;
    }
    while (pending.size >= MAX_PROXY_IN_FLIGHT) await Promise.race(pending);
    const task = proxy.handle(message).then(
      (response) => {
        if (response) io.write(`${JSON.stringify(response)}\n`);
      },
      () => refuse(-32603, "Internal error"),
    );
    pending.add(task);
    void task.finally(() => pending.delete(task));
  };
  for await (const chunk of io.input) {
    buffer +=
      typeof chunk === "string"
        ? chunk
        : decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (dropping) dropping = false;
      else if (line.length > MAX_PROXY_FRAME_BYTES)
        refuse(-32600, "Frame too large");
      else if (line) await answer(line);
      newline = buffer.indexOf("\n");
    }
    if (buffer.length > MAX_PROXY_FRAME_BYTES) {
      if (!dropping) refuse(-32600, "Frame too large");
      dropping = true;
      buffer = "";
    }
  }
  if (buffer.trim() && !dropping) await answer(buffer.trim());
  await Promise.all(pending);
}

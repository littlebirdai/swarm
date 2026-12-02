import * as fs from "node:fs";
import * as path from "node:path";
import { resolveCastInvocation } from "../castInvocation.js";
import { BROKER_PROXY_SERVER_NAME } from "./broker-proxy-server.js";

export const BROKER_MCP_CONFIG_FILE = "mcp-broker.json";
export const BROKER_SERVE_ARGS = ["mcp", "broker", "serve"] as const;
const CODEX_SERVER_KEY = "codecast_broker";

export type BrokerMcpServerEntry = { command: string; args: string[] };
export type WorkerMcpConfig = { mcpServers: Record<string, unknown> };

const SECRET_KEY =
  /(authorization|bearer|token|secret|password|api[_-]?key|access[_-]?key|credential|cookie)/iu;
const SECRET_VALUE =
  /(\bbearer\s+\S{8,}|\b(?:sk|pk|rk|ghp|gho|ghs|xox[abp]|lin_api|ntn|sntrys|phx)[_-][A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/iu;

export class UpstreamSecretInWorkerError extends Error {
  constructor(where: string) {
    super(
      `refused: ${where} carries a credential. External MCP servers reach workers only through the codecast broker.`,
    );
    this.name = "UpstreamSecretInWorkerError";
  }
}

function findSecret(value: unknown, where: string): string | null {
  if (typeof value === "string") return SECRET_VALUE.test(value) ? where : null;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const hit = findSecret(item, `${where}[${index}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      const at = `${where}.${key}`;
      if (SECRET_KEY.test(key) && item !== "" && item !== null) return at;
      const hit = findSecret(item, at);
      if (hit) return hit;
    }
  }
  return null;
}

export function assertNoUpstreamSecrets(value: unknown, where: string): void {
  const hit = findSecret(value, where);
  if (hit) throw new UpstreamSecretInWorkerError(hit);
}

export function assertBrokeredWorkerMcpConfig(config: WorkerMcpConfig): void {
  for (const [name, entry] of Object.entries(config.mcpServers)) {
    const server = (entry ?? {}) as Record<string, unknown>;
    if (server.headers !== undefined || server.env !== undefined)
      throw new UpstreamSecretInWorkerError(`mcpServers.${name}`);
    assertNoUpstreamSecrets(server, `mcpServers.${name}`);
  }
}

export function brokerMcpServerEntry(
  invocation: { cmd: string; prefixArgs: string[] } = resolveCastInvocation(),
): BrokerMcpServerEntry {
  return {
    command: invocation.cmd,
    args: [...invocation.prefixArgs, ...BROKER_SERVE_ARGS],
  };
}

export function brokerWorkerMcpConfig(
  entry: BrokerMcpServerEntry = brokerMcpServerEntry(),
): WorkerMcpConfig {
  const config = { mcpServers: { [BROKER_PROXY_SERVER_NAME]: entry } };
  assertBrokeredWorkerMcpConfig(config);
  return config;
}

export function writeBrokerMcpConfig(
  dir: string,
  entry: BrokerMcpServerEntry = brokerMcpServerEntry(),
): string {
  const config = brokerWorkerMcpConfig(entry);
  const file = path.join(dir, BROKER_MCP_CONFIG_FILE);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, {
    mode: 0o600,
  });
  fs.renameSync(tmp, file);
  return file;
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

export function brokerMcpLaunchArgs(
  agent: string,
  io: { dir: string; entry?: BrokerMcpServerEntry },
): string[] {
  const entry = io.entry ?? brokerMcpServerEntry();
  if (agent === "claude")
    return ["--mcp-config", writeBrokerMcpConfig(io.dir, entry)];
  if (agent === "codex") {
    assertBrokeredWorkerMcpConfig(brokerWorkerMcpConfig(entry));
    return [
      "-c",
      `mcp_servers.${CODEX_SERVER_KEY}.command=${tomlString(entry.command)}`,
      "-c",
      `mcp_servers.${CODEX_SERVER_KEY}.args=[${entry.args.map(tomlString).join(",")}]`,
    ];
  }
  return [];
}

export function brokerMcpLaunchFragment(
  agent: string,
  io: {
    dir: string;
    escape: (s: string) => string;
    entry?: BrokerMcpServerEntry;
  },
): string {
  const args = brokerMcpLaunchArgs(agent, io);
  return args.length ? ` ${args.map(io.escape).join(" ")}` : "";
}

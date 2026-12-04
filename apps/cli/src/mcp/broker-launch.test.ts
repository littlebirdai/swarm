import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  assertBrokeredWorkerMcpConfig,
  assertNoUpstreamSecrets,
  brokerMcpLaunchArgs,
  brokerMcpLaunchFragment,
  brokerWorkerMcpConfig,
  UpstreamSecretInWorkerError,
  writeBrokerMcpConfig,
} from "./broker-launch.js";

const ENTRY = {
  command: "/usr/local/bin/swarm",
  args: ["mcp", "broker", "serve"],
};
const LINEAR_TOKEN = ["lin", "api", "abcdefghijklmnop0123"].join("_");
const dirs: string[] = [];
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "broker-launch-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("worker MCP config", () => {
  test("names only the broker, with no env, headers or credential", () => {
    expect(brokerWorkerMcpConfig(ENTRY)).toEqual({
      mcpServers: { "swarm-broker": ENTRY },
    });
  });

  test("the written file holds the same config, readable only by its owner", () => {
    const file = writeBrokerMcpConfig(tempDir(), ENTRY);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(
      brokerWorkerMcpConfig(ENTRY),
    );
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  const legacy: [string, Record<string, unknown>][] = [
    [
      "an Authorization header",
      {
        url: "https://mcp.linear.app/mcp",
        headers: { Authorization: `Bearer ${LINEAR_TOKEN}` },
      },
    ],
    [
      "a token in env",
      {
        command: "npx",
        args: ["linear-mcp"],
        env: { LINEAR_API_KEY: LINEAR_TOKEN },
      },
    ],
    ["an empty-looking env block", { command: "npx", env: {} }],
    [
      "a token in args",
      { command: "npx", args: ["linear-mcp", "--token", LINEAR_TOKEN] },
    ],
    [
      "a token in a url",
      { url: `https://mcp.example.com/mcp?auth=${LINEAR_TOKEN}` },
    ],
  ];
  for (const [what, server] of legacy)
    test(`refuses a direct-token server with ${what}`, () => {
      expect(() =>
        assertBrokeredWorkerMcpConfig({ mcpServers: { linear: server } }),
      ).toThrow(UpstreamSecretInWorkerError);
    });

  test("refuses to build a broker entry whose own args carry a credential", () => {
    expect(() =>
      brokerWorkerMcpConfig({
        command: "swarm",
        args: ["--api-key", `sk_${"x".repeat(20)}`],
      }),
    ).toThrow(UpstreamSecretInWorkerError);
  });

  test("the guard names where it found a credential without echoing it", () => {
    let message = "";
    try {
      assertNoUpstreamSecrets(
        { env: { OAUTH: `Bearer ${LINEAR_TOKEN}` } },
        "worker",
      );
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("worker.env.OAUTH");
    expect(message).not.toContain(LINEAR_TOKEN);
  });
});

describe("launch args", () => {
  test("claude gets --mcp-config pointing at the broker file", () => {
    const dir = tempDir();
    const args = brokerMcpLaunchArgs("claude", { dir, entry: ENTRY });
    expect(args).toEqual(["--mcp-config", path.join(dir, "mcp-broker.json")]);
  });

  test("codex gets the broker as a -c server", () => {
    expect(
      brokerMcpLaunchArgs("codex", { dir: tempDir(), entry: ENTRY }),
    ).toEqual([
      "-c",
      'mcp_servers.codecast_broker.command="/usr/local/bin/swarm"',
      "-c",
      'mcp_servers.codecast_broker.args=["mcp","broker","serve"]',
    ]);
  });

  test("other agents get nothing, and the fragment is shell escaped", () => {
    expect(
      brokerMcpLaunchFragment("grok", {
        dir: tempDir(),
        escape: (s) => s,
        entry: ENTRY,
      }),
    ).toBe("");
    const fragment = brokerMcpLaunchFragment("codex", {
      dir: tempDir(),
      escape: (s) => `'${s}'`,
      entry: ENTRY,
    });
    expect(
      fragment.startsWith(" '-c' 'mcp_servers.codecast_broker.command="),
    ).toBe(true);
  });
});

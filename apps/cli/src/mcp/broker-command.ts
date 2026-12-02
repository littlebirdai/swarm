import type { Command } from "commander";
import type { PublishDeps } from "../castApi.js";
import { cliFetch } from "../cliHttp.js";
import { getVersion } from "../cliVersion.js";
import { commandGroup } from "../commandGroups.js";
import { scopeFor } from "../lineScope.js";
import {
  BrokerRequestError,
  createBrokerClient,
  type BrokerPost,
} from "./broker-client.js";
import {
  createBrokerProxy,
  serveBrokerProxyStdio,
} from "./broker-proxy-server.js";
import { brokerWorkerMcpConfig } from "./broker-launch.js";

export function brokerPost(
  deps: Pick<PublishDeps, "getCliEndpoint">,
  doFetch: typeof cliFetch = cliFetch,
): BrokerPost {
  return async (urlPath, body, opts) => {
    const { siteUrl, apiToken } = deps.getCliEndpoint();
    const response = await doFetch(
      `${siteUrl}${urlPath}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          opts.withApiToken ? { api_token: apiToken, ...body } : body,
        ),
      },
      {},
    );
    const text = await response.text();
    let parsed: { error?: unknown; code?: unknown } | null = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new BrokerRequestError(
        `the broker answered ${response.status} without JSON`,
        null,
      );
    }
    if (!response.ok)
      throw new BrokerRequestError(
        String(parsed?.error ?? `the broker answered ${response.status}`),
        typeof parsed?.code === "string" ? parsed.code : null,
      );
    return parsed;
  };
}

function sessionKey(deps: PublishDeps): string {
  return deps.detectCurrentSessionId() ?? `proc-${process.ppid}`;
}

async function clientFor(deps: PublishDeps, team: string | undefined) {
  const scope = (await scopeFor(deps, team, false)) as {
    team_id?: string;
    conversation_id?: string;
  };
  return createBrokerClient({
    post: brokerPost(deps),
    sessionId: sessionKey(deps),
    teamId: scope.team_id,
    conversationId: scope.conversation_id,
  });
}

export function registerMcpCommand(program: Command, deps: PublishDeps): void {
  const mcp = program
    .command("mcp")
    .description(commandGroup("mcp").description);
  const broker = mcp
    .command("broker")
    .description("External MCP servers through the codecast broker");

  broker
    .command("serve")
    .description("Serve brokered MCP tools to an agent over stdio")
    .option("--team <name>", "Workspace whose connections to serve")
    .action(async (o: { team?: string }) => {
      const client = await clientFor(deps, o.team);
      const proxy = createBrokerProxy({ client, version: getVersion() });
      try {
        await serveBrokerProxyStdio(proxy, {
          input: process.stdin,
          write: (line) => process.stdout.write(line),
        });
      } finally {
        await client.close();
      }
    });

  broker
    .command("tools")
    .description("The tools each active brokered connection offers")
    .option("--team <name>", "Workspace to read")
    .option("--json", "Print JSON")
    .action(async (o: { team?: string; json?: boolean }) => {
      const client = await clientFor(deps, o.team);
      try {
        const rows = [];
        for (const connection of await client.connections()) {
          const listed = await client.tools(connection.connector_id);
          rows.push({
            connector_id: connection.connector_id,
            read_allowlist: connection.read_allowlist,
            ...(listed.ok
              ? { tools: listed.tools.map((tool) => tool.name) }
              : { error: listed.error }),
          });
        }
        if (o.json) {
          console.log(JSON.stringify(rows, null, 2));
          return;
        }
        if (!rows.length) {
          console.log("No active brokered connections");
          return;
        }
        for (const row of rows) {
          const tools =
            "tools" in row
              ? row.tools
                  .map((name) =>
                    row.read_allowlist.includes(name) ? name : `${name}*`,
                  )
                  .join(", ")
              : `unavailable: ${row.error}`;
          console.log(`${row.connector_id}: ${tools}`);
        }
      } finally {
        await client.close();
      }
    });

  broker
    .command("config")
    .description("The MCP config a worker gets: the broker, no credentials")
    .action(() => {
      console.log(JSON.stringify(brokerWorkerMcpConfig(), null, 2));
    });
}

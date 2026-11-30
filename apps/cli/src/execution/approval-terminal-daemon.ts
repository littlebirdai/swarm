import { parseExecutionAgentClientId } from "@codecast/agent-clients/agentClients";
import type { ServerResponse } from "node:http";
import type { SyncService } from "../syncService";
import { prepareTerminalApproval } from "./approval-launch";

const launches = new Map<
  string,
  Awaited<ReturnType<typeof prepareTerminalApproval>>
>();

export async function terminalApprovalRequest(
  path: string,
  body: string,
  sync: SyncService,
  response: ServerResponse,
) {
  try {
    const input = JSON.parse(body);
    if (!input || typeof input !== "object" || Array.isArray(input))
      throw new Error("Invalid terminal launch payload.");
    if (path === "/approval/terminal/end") {
      const id = input.id;
      const launch = typeof id === "string" ? launches.get(id) : undefined;
      if (launch) {
        await launch.end();
        launch.hook?.close();
        launches.delete(id);
      }
      response.writeHead(204).end();
      return;
    }
    const { cwd, providerSession, conversationId } = input;
    const agent = parseExecutionAgentClientId(input.agent);
    if (
      agent === "grok" ||
      typeof cwd !== "string" ||
      !cwd.trim() ||
      typeof providerSession !== "string" ||
      !/^[A-Za-z0-9_-]{1,160}$/.test(providerSession) ||
      (conversationId !== undefined && typeof conversationId !== "string")
    )
      throw new Error("Invalid terminal launch payload.");
    const id = crypto.randomUUID();
    const launch = await prepareTerminalApproval(sync, {
      agent,
      cwd,
      providerSession,
      conversationId,
      unattended: input.unattended === true,
    });
    launches.set(id, launch);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ id, args: launch.args, env: launch.env }));
  } catch (error) {
    response
      .writeHead(400, { "Content-Type": "text/plain" })
      .end(
        error instanceof Error
          ? error.message
          : "Could not prepare terminal launch.",
      );
  }
}

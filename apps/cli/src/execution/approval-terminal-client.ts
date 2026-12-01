import type { LocalAgentClientId } from "@codecast/agent-clients/agentClients";
import { defaultConfigDir } from "../config/configDir";
import { readIdentity } from "../loopbackIdentity";

const daemonRequired =
  "Start the codecast daemon first; the approval policy needs it.";

export async function postApprovalDaemon(
  target: string,
  body: object,
  signal = AbortSignal.timeout(10_000),
) {
  const identity = readIdentity(defaultConfigDir());
  if (!identity?.port) throw new Error(daemonRequired);
  const origin = `http://127.0.0.1:${identity.port}`;
  let response: Response;
  try {
    response = await fetch(`${origin}/approval/${target}`, {
      method: "POST",
      headers: {
        Origin: origin,
        Authorization: `Bearer ${identity.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal,
    });
  } catch {
    signal.throwIfAborted();
    throw new Error(daemonRequired);
  }
  if ([401, 403, 404, 503].includes(response.status))
    throw new Error(daemonRequired);
  if (!response.ok) throw new Error(await response.text());
  return response;
}

export async function registerTerminalApproval(input: {
  agent: LocalAgentClientId;
  cwd: string;
  providerSession: string;
  conversationId?: string;
  unattended?: boolean;
}) {
  const response = await postApprovalDaemon("terminal/register", input);
  const result: {
    id: string;
    args: string[];
    env?: Record<string, string>;
  } = await response.json();
  return {
    ...result,
    async end() {
      await postApprovalDaemon("terminal/end", { id: result.id });
    },
  };
}

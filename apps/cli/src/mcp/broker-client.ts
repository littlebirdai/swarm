import { isBrokerCapability } from "@codecast/connectors/mcp-broker-upstream";

export const BROKER_ROUTE_PREFIX = "/cli/mcp-broker";
const RENEW_MARGIN_MS = 60_000;

export type BrokerPost = (
  path: string,
  body: Record<string, unknown>,
  opts: { withApiToken: boolean },
) => Promise<unknown>;

export class BrokerRequestError extends Error {
  constructor(
    message: string,
    readonly code: string | null,
  ) {
    super(message);
    this.name = "BrokerRequestError";
  }
}

export type BrokerConnection = {
  connection_id: string;
  connector_id: string;
  read_allowlist: string[];
};

export type BrokerTool = {
  name: string;
  description?: string;
  inputSchema?: unknown;
};

export type BrokerCallState =
  | "received"
  | "policy_checked"
  | "read_allowed"
  | "pending_approval"
  | "approved"
  | "forwarding"
  | "settled_ok"
  | "settled_denied"
  | "settled_error"
  | "settled_expired";

export type BrokerCallTicket = {
  call_id: string;
  state: BrokerCallState;
  call_digest: string;
  expires_at: number;
};

export type BrokerCallStatus = {
  call_id: string;
  state: BrokerCallState;
  settled_reason?: string;
  expires_at: number;
  result_json?: string;
  error_message?: string;
};

export type BrokerClientOptions = {
  post: BrokerPost;
  sessionId: string;
  teamId?: string;
  conversationId?: string;
  now?: () => number;
};

const RENEWABLE = new Set(["capability_expired", "capability_revoked"]);

export function createBrokerClient(options: BrokerClientOptions) {
  const now = options.now ?? Date.now;
  let held: { capability: string; expiresAt: number } | null = null;
  let minting: Promise<string> | null = null;

  function mint(): Promise<string> {
    if (!minting)
      minting = mintOnce().finally(() => {
        minting = null;
      });
    return minting;
  }

  async function mintOnce(): Promise<string> {
    const answer = (await options.post(
      `${BROKER_ROUTE_PREFIX}/capability`,
      {
        session_id: options.sessionId,
        ...(options.teamId ? { team_id: options.teamId } : {}),
        ...(options.conversationId
          ? { conversation_id: options.conversationId }
          : {}),
      },
      { withApiToken: true },
    )) as { capability?: unknown; expires_at?: unknown };
    if (
      !isBrokerCapability(answer?.capability) ||
      typeof answer.expires_at !== "number"
    )
      throw new BrokerRequestError("the broker sent no capability", null);
    held = { capability: answer.capability, expiresAt: answer.expires_at };
    return held.capability;
  }

  async function capability(): Promise<string> {
    if (held && held.expiresAt - RENEW_MARGIN_MS > now())
      return held.capability;
    return mint();
  }

  async function send<T>(
    route: string,
    body: Record<string, unknown>,
  ): Promise<T> {
    const first = await capability();
    try {
      return (await options.post(
        `${BROKER_ROUTE_PREFIX}/${route}`,
        { ...body, capability: first },
        { withApiToken: false },
      )) as T;
    } catch (error) {
      if (
        !(error instanceof BrokerRequestError) ||
        !RENEWABLE.has(error.code ?? "")
      )
        throw error;
      if (held?.capability === first) held = null;
      return (await options.post(
        `${BROKER_ROUTE_PREFIX}/${route}`,
        { ...body, capability: await capability() },
        { withApiToken: false },
      )) as T;
    }
  }

  return {
    connections: () => send<BrokerConnection[]>("connections", {}),
    tools: (connectorId: string) =>
      send<{ ok: true; tools: BrokerTool[] } | { ok: false; error: string }>(
        "tools",
        { connector_id: connectorId },
      ),
    call: (input: {
      connectorId: string;
      toolName: string;
      args: unknown;
      workerPermissionMode?: string;
    }) =>
      send<BrokerCallTicket>("call", {
        connector_id: input.connectorId,
        tool_name: input.toolName,
        args_json: JSON.stringify(input.args ?? {}),
        ...(input.workerPermissionMode
          ? { worker_permission_mode: input.workerPermissionMode }
          : {}),
      }),
    status: (callId: string) =>
      send<BrokerCallStatus>("status", { call_id: callId }),
    async close(): Promise<void> {
      if (!held) return;
      const capability = held.capability;
      held = null;
      await options
        .post(
          `${BROKER_ROUTE_PREFIX}/revoke`,
          { capability },
          { withApiToken: false },
        )
        .catch(() => undefined);
    },
  };
}

export type BrokerClient = ReturnType<typeof createBrokerClient>;

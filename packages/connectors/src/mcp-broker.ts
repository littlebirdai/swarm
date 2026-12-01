import {
  admitBrokerCall,
  brokerEndpointRefusal,
  canonicalBrokerJson,
  computeBrokerCallDigest,
  DEFAULT_BROKER_APPROVAL_TTL_MS,
  isBrokerToolName,
  normalizeReadAllowlist,
  scrubBrokerText,
  scrubBrokerValue,
  type BrokerToolClassification,
} from "./mcp-broker-policy";
import {
  brokerConnectionServes,
  INITIAL_BROKER_CONNECTION_STATE,
  isBrokerCallSettled,
  transitionBrokerCall,
  transitionBrokerConnection,
  type BrokerCallEvent,
  type BrokerCallState,
  type BrokerConnectionEvent,
  type BrokerConnectionRefusal,
  type BrokerConnectionState,
  type BrokerSettledReason,
} from "./mcp-broker-state";

export type BrokerFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    redirect: "manual";
  },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export type BrokerCredentialSource = (input: {
  workspace: string;
  connectorId: string;
}) => Promise<string | null>;

export type McpBrokerOptions = {
  credentials: BrokerCredentialSource;
  fetch: BrokerFetch;
  now?: () => number;
  approvalTtlMs?: number;
  newCallId?: () => string;
  ownHosts?: readonly string[];
};

export type BrokerToolRequest = {
  workspace: string;
  connectorId: string;
  toolName: string;
  args: unknown;
  workerPermissionMode?: string;
};

export type BrokerWorkerResult =
  | { status: "ok"; callId: string; result: unknown }
  | {
      status: "pending_approval";
      callId: string;
      callDigest: string;
      expiresAt: number;
    }
  | {
      status: "denied";
      callId?: string;
      reason: BrokerSettledReason | "connection_unavailable";
    }
  | { status: "expired"; callId: string }
  | { status: "error"; callId: string; message: string };

export type BrokerApprovalCard = {
  callId: string;
  workspace: string;
  connectorId: string;
  toolName: string;
  args: unknown;
  callDigest: string;
  expiresAt: number;
};

export type BrokerDecisionResult =
  | { status: "refused"; reason: string }
  | BrokerWorkerResult;

type BrokerConnection = {
  workspace: string;
  connectorId: string;
  endpointUrl: string | null;
  state: BrokerConnectionState;
  readAllowlist: string[];
};

type BrokerCall = {
  callId: string;
  workspace: string;
  connectorId: string;
  toolName: string;
  argsJson: string;
  classification: BrokerToolClassification;
  callDigest: string;
  state: BrokerCallState;
  expiresAt: number;
  settledReason?: BrokerSettledReason;
  result?: unknown;
  errorMessage?: string;
};

function connectionKey(workspace: string, connectorId: string): string {
  return `${workspace}\u0000${connectorId}`;
}

export function createMcpBroker(options: McpBrokerOptions) {
  const now = options.now ?? Date.now;
  const ttl = options.approvalTtlMs ?? DEFAULT_BROKER_APPROVAL_TTL_MS;
  let sequence = 0;
  const newCallId = options.newCallId ?? (() => `mcp-call-${(sequence += 1)}`);
  const connections = new Map<string, BrokerConnection>();
  const calls = new Map<string, BrokerCall>();

  function connectionOf(workspace: string, connectorId: string) {
    const key = connectionKey(workspace, connectorId);
    let row = connections.get(key);
    if (!row) {
      row = {
        workspace,
        connectorId,
        endpointUrl: null,
        state: INITIAL_BROKER_CONNECTION_STATE,
        readAllowlist: [],
      };
      connections.set(key, row);
    }
    return row;
  }

  function step(call: BrokerCall, event: BrokerCallEvent): boolean {
    const next = transitionBrokerCall(call.state, event);
    if (!next.ok) return false;
    call.state = next.state;
    if (next.settledReason) call.settledReason = next.settledReason;
    return true;
  }

  function settlePendingFor(connection: BrokerConnection) {
    for (const call of calls.values()) {
      if (
        call.workspace === connection.workspace &&
        call.connectorId === connection.connectorId
      )
        step(call, { type: "connection_revoked" });
    }
  }

  function changeConnection(
    workspace: string,
    connectorId: string,
    event: BrokerConnectionEvent,
  ):
    | { ok: true; state: BrokerConnectionState }
    | { ok: false; reason: BrokerConnectionRefusal } {
    const connection = connectionOf(workspace, connectorId);
    const next = transitionBrokerConnection(connection.state, event);
    if (!next.ok) return { ok: false, reason: next.reason };
    connection.state = next.state;
    if (!brokerConnectionServes(connection.state)) settlePendingFor(connection);
    return { ok: true, state: connection.state };
  }

  function workerView(call: BrokerCall): BrokerWorkerResult {
    switch (call.state) {
      case "settled_ok":
        return { status: "ok", callId: call.callId, result: call.result };
      case "settled_expired":
        return { status: "expired", callId: call.callId };
      case "settled_error":
        return {
          status: "error",
          callId: call.callId,
          message: call.errorMessage ?? "upstream error",
        };
      case "settled_denied":
        return {
          status: "denied",
          callId: call.callId,
          reason: call.settledReason ?? "policy_denied",
        };
      default:
        return {
          status: "pending_approval",
          callId: call.callId,
          callDigest: call.callDigest,
          expiresAt: call.expiresAt,
        };
    }
  }

  async function forward(call: BrokerCall): Promise<BrokerWorkerResult> {
    const connection = connectionOf(call.workspace, call.connectorId);
    if (!brokerConnectionServes(connection.state) || !connection.endpointUrl) {
      step(call, { type: "connection_revoked" });
      return workerView(call);
    }
    const args = JSON.parse(call.argsJson) as unknown;
    const recomputed = computeBrokerCallDigest({
      workspace: call.workspace,
      connectorId: call.connectorId,
      toolName: call.toolName,
      args,
    });
    if (recomputed !== call.callDigest) {
      step(call, { type: "deny_policy" });
      return workerView(call);
    }
    if (!step(call, { type: "forward_started" })) return workerView(call);
    const secrets: string[] = [];
    try {
      const token = await options.credentials({
        workspace: call.workspace,
        connectorId: call.connectorId,
      });
      if (!token) throw new Error("no credential for this connector");
      secrets.push(token);
      if (!brokerConnectionServes(connection.state))
        throw new Error("connection_revoked: the connection stopped serving");
      const response = await options.fetch(connection.endpointUrl, {
        method: "POST",
        redirect: "manual",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: call.callId,
          method: "tools/call",
          params: { name: call.toolName, arguments: args },
        }),
      });
      if (response.status >= 300 && response.status < 400)
        throw new Error(
          `upstream answered ${response.status}: redirects are refused`,
        );
      const text = await response.text();
      if (!response.ok)
        throw new Error(
          `upstream answered ${response.status}: ${text.slice(0, 2_000)}`,
        );
      const body = JSON.parse(text) as {
        result?: unknown;
        error?: { message?: unknown };
      };
      if (body.error)
        throw new Error(`upstream error: ${String(body.error.message ?? "")}`);
      call.result = scrubBrokerValue(body.result ?? null, secrets);
      step(call, { type: "forward_succeeded" });
    } catch (error) {
      call.errorMessage = scrubBrokerText(
        error instanceof Error ? error.message : String(error),
        secrets,
      );
      step(call, { type: "forward_failed" });
    }
    return workerView(call);
  }

  function expireIfDue(call: BrokerCall) {
    if (!isBrokerCallSettled(call.state) && call.expiresAt <= now())
      step(call, { type: "expire" });
  }

  return {
    configure(input: {
      workspace: string;
      connectorId: string;
      endpointUrl: string;
      readAllowlist: readonly unknown[];
    }) {
      const refusal = brokerEndpointRefusal(
        input.endpointUrl,
        options.ownHosts,
      );
      if (refusal) return { ok: false as const, reason: refusal };
      if (!isBrokerToolName(input.connectorId))
        return { ok: false as const, reason: "invalid connector id" };
      const result = changeConnection(
        input.workspace,
        input.connectorId,
        "configure",
      );
      if (!result.ok) return result;
      const connection = connectionOf(input.workspace, input.connectorId);
      connection.endpointUrl = input.endpointUrl;
      connection.readAllowlist = normalizeReadAllowlist(input.readAllowlist);
      return result;
    },
    setReadAllowlist(
      workspace: string,
      connectorId: string,
      readAllowlist: readonly unknown[],
    ) {
      const connection = connectionOf(workspace, connectorId);
      if (connection.state === "revoked")
        return { ok: false as const, reason: "connection_revoked" as const };
      connection.readAllowlist = normalizeReadAllowlist(readAllowlist);
      return { ok: true as const, readAllowlist: connection.readAllowlist };
    },
    transition(
      workspace: string,
      connectorId: string,
      event: BrokerConnectionEvent,
    ) {
      return changeConnection(workspace, connectorId, event);
    },
    connectionState(workspace: string, connectorId: string) {
      return connectionOf(workspace, connectorId).state;
    },
    async callTool(request: BrokerToolRequest): Promise<BrokerWorkerResult> {
      const connection = connectionOf(request.workspace, request.connectorId);
      if (!brokerConnectionServes(connection.state))
        return { status: "denied", reason: "connection_unavailable" };
      const argsJson = canonicalBrokerJson(request.args ?? null);
      const admitted = admitBrokerCall({
        toolName: request.toolName,
        readAllowlist: connection.readAllowlist,
        workerPermissionMode: request.workerPermissionMode,
      });
      const call: BrokerCall = {
        callId: newCallId(),
        workspace: request.workspace,
        connectorId: request.connectorId,
        toolName: request.toolName,
        argsJson,
        classification: admitted.classification,
        callDigest: computeBrokerCallDigest({
          workspace: request.workspace,
          connectorId: request.connectorId,
          toolName: request.toolName,
          args: JSON.parse(argsJson),
        }),
        state: admitted.state,
        expiresAt: now() + ttl,
      };
      calls.set(call.callId, call);
      if (call.state === "read_allowed") return forward(call);
      return workerView(call);
    },
    approvalCard(callId: string): BrokerApprovalCard | null {
      const call = calls.get(callId);
      if (!call) return null;
      expireIfDue(call);
      if (call.state !== "pending_approval") return null;
      return {
        callId: call.callId,
        workspace: call.workspace,
        connectorId: call.connectorId,
        toolName: call.toolName,
        args: JSON.parse(call.argsJson),
        callDigest: call.callDigest,
        expiresAt: call.expiresAt,
      };
    },
    async decide(input: {
      callId: string;
      decision: "approve" | "deny";
      callDigest: string;
    }): Promise<BrokerDecisionResult> {
      const call = calls.get(input.callId);
      if (!call) return { status: "refused", reason: "unknown_call" };
      expireIfDue(call);
      if (input.decision === "deny") {
        if (input.callDigest !== call.callDigest)
          return { status: "refused", reason: "digest_mismatch" };
        const denied = transitionBrokerCall(call.state, { type: "deny" });
        if (!denied.ok) return { status: "refused", reason: denied.reason };
        step(call, { type: "deny" });
        return workerView(call);
      }
      const next = transitionBrokerCall(call.state, {
        type: "approve",
        presentedDigest: input.callDigest,
        boundDigest: call.callDigest,
      });
      if (!next.ok) return { status: "refused", reason: next.reason };
      call.state = next.state;
      return forward(call);
    },
    result(callId: string): BrokerWorkerResult | null {
      const call = calls.get(callId);
      if (!call) return null;
      expireIfDue(call);
      return workerView(call);
    },
    expireStale(): number {
      let expired = 0;
      for (const call of calls.values()) {
        const before = call.state;
        expireIfDue(call);
        if (call.state !== before) expired += 1;
      }
      return expired;
    },
  };
}

export type McpBroker = ReturnType<typeof createMcpBroker>;

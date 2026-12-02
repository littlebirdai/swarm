import { api } from "@codecast/convex/convex/_generated/api";
import { useSyncCollection } from "./useSyncCollection";
import { useCollectionRows } from "./useCollectionRows";

export type McpBrokerConnectionRow = {
  _id: string;
  client_key: string;
  workspace: string;
  workspace_label: string;
  team_id?: string;
  connector_id: string;
  endpoint_host: string;
  state: "unconfigured" | "connected" | "active" | "suspended" | "revoked";
  read_allowlist: string[];
  has_credential: boolean;
  updated_at: number;
};

export type McpBrokerApprovalRow = {
  _id: string;
  workspace: string;
  workspace_label: string;
  connection_id: string;
  connector_id: string;
  endpoint_host: string;
  conversation_id?: string;
  tool_name: string;
  args_preview: string;
  args_truncated: boolean;
  call_digest: string;
  expires_at: number;
  created_at: number;
};

const connectionSig = (r: McpBrokerConnectionRow) =>
  `${r.state}|${r.connector_id}|${r.endpoint_host}|${r.read_allowlist.join(",")}|${r.has_credential}|${r.workspace_label}`;
const approvalSig = (r: McpBrokerApprovalRow) =>
  `${r.call_digest}|${r.expires_at}`;
const byName = (a: McpBrokerConnectionRow, b: McpBrokerConnectionRow) =>
  a.workspace_label.localeCompare(b.workspace_label) ||
  a.connector_id.localeCompare(b.connector_id);
const oldestFirst = (a: McpBrokerApprovalRow, b: McpBrokerApprovalRow) =>
  a.created_at - b.created_at;

export function useMcpBroker(): {
  connections: McpBrokerConnectionRow[];
  approvals: McpBrokerApprovalRow[];
  ready: boolean;
} {
  const connectionsFeed = useSyncCollection(
    "mcpBrokerConnections",
    api.mcpBrokerViews.listViewerConnections,
    {},
  );
  const approvalsFeed = useSyncCollection(
    "mcpBrokerApprovals",
    api.mcpBrokerViews.listViewerApprovals,
    {},
  );
  const connections = useCollectionRows<McpBrokerConnectionRow>(
    "mcpBrokerConnections",
    { sig: connectionSig, sort: byName },
  );
  const approvals = useCollectionRows<McpBrokerApprovalRow>(
    "mcpBrokerApprovals",
    { sig: approvalSig, sort: oldestFirst },
  );
  return {
    connections,
    approvals,
    ready: connectionsFeed.ready && approvalsFeed.ready,
  };
}

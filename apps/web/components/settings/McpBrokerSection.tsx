import { useMemo, useState } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useQueryNoThrow } from "../../hooks/useQueryNoThrow";
import { Hand, Plus, Server } from "lucide-react";
import { useInboxStore } from "../../store/inboxStore";
import {
  useMcpBroker,
  type McpBrokerApprovalRow,
  type McpBrokerConnectionRow,
} from "../../hooks/use-mcp-broker";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { formatDuration } from "../../lib/conversationFormat";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsBadge, SettingsSection, type SettingsBadgeTone } from "./ui";
import { SwitchReview } from "../consequential/ConsequentialSwitch";
import {
  brokerCallApproveLedger,
  brokerConnectionActivateLedger,
  brokerConnectionRevokeLedger,
} from "../consequential/mcp-broker-ledgers";

const STATE_TONE: Record<McpBrokerConnectionRow["state"], SettingsBadgeTone> = {
  unconfigured: "muted",
  connected: "yellow",
  active: "green",
  suspended: "muted",
  revoked: "red",
};

type Review =
  | { kind: "approve"; call: McpBrokerApprovalRow }
  | {
      kind: "activate";
      row: McpBrokerConnectionRow;
      event: "activate" | "resume";
    }
  | { kind: "revoke"; row: McpBrokerConnectionRow };

function prettyJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function prettyArgs(row: McpBrokerApprovalRow): string {
  return row.args_truncated
    ? `${row.args_preview}…`
    : prettyJson(row.args_preview);
}

function ApproveReview({
  call,
  now,
  onClose,
  onConfirm,
}: {
  call: McpBrokerApprovalRow;
  now: number;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const full = useQueryNoThrow(
    api.mcpBrokerViews.approvalArguments,
    call.args_truncated ? { call_id: call._id } : "skip",
  ).data;
  const complete =
    !call.args_truncated || (!!full && full.call_digest === call.call_digest);
  const args = call.args_truncated
    ? full
      ? prettyJson(full.args_json)
      : ""
    : prettyArgs(call);
  return (
    <SwitchReview
      ledger={{
        ...brokerCallApproveLedger({
          server: call.connector_id,
          host: call.endpoint_host,
          tool: call.tool_name,
          workspace: call.workspace_label,
          expiresIn: formatDuration(now, call.expires_at) || "<1m",
        }),
        ...(complete ? {} : { blocked: "Loading the full arguments" }),
      }}
      onClose={onClose}
      onConfirm={() => {
        if (complete) onConfirm();
      }}
    >
      <pre
        className="mx-5 max-h-80 overflow-auto rounded-md border border-sol-border bg-sol-bg px-3 py-2 font-mono text-[12px] text-sol-text-muted"
        data-broker-review-args
      >
        {args}
      </pre>
    </SwitchReview>
  );
}

function ApprovalRow({
  row,
  now,
  onApprove,
  onDeny,
}: {
  row: McpBrokerApprovalRow;
  now: number;
  onApprove: () => void;
  onDeny: () => void;
}) {
  return (
    <li className="space-y-2 px-4 py-3" data-broker-approval={row._id}>
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate font-mono text-[13px] text-sol-text">
              {row.connector_id} · {row.tool_name}
            </span>
            {row.args_truncated && (
              <SettingsBadge tone="yellow" data-broker-args-truncated>
                partial
              </SettingsBadge>
            )}
          </div>
          <div className="truncate text-[12px] text-sol-text-dim">
            {row.endpoint_host} · {row.workspace_label} ·{" "}
            {formatDuration(now, row.expires_at) || "<1m"} left
          </div>
        </div>
        <Button size="sm" variant="ghost" onClick={onDeny} data-broker-deny>
          Deny
        </Button>
        <Button size="sm" onClick={onApprove} data-broker-approve>
          Approve
        </Button>
      </div>
      <pre
        className="max-h-56 overflow-auto rounded-md border border-sol-border bg-sol-bg px-3 py-2 font-mono text-[12px] text-sol-text-muted"
        data-broker-args
      >
        {prettyArgs(row)}
      </pre>
    </li>
  );
}

function ConnectionRow({
  row,
  onReview,
  onSuspend,
}: {
  row: McpBrokerConnectionRow;
  onReview: (review: Review) => void;
  onSuspend: () => void;
}) {
  const stub = row._id.startsWith("pending:");
  return (
    <li
      className="flex items-center gap-3 px-4 py-2.5"
      data-broker-connection={row.connector_id}
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate font-mono text-[13px] text-sol-text">
            {row.connector_id}
          </span>
          <SettingsBadge tone={STATE_TONE[row.state]} data-broker-state>
            {row.state}
          </SettingsBadge>
        </div>
        <div className="truncate text-[12px] text-sol-text-dim">
          {row.endpoint_host} · {row.workspace_label || "…"} ·{" "}
          {row.read_allowlist.length} read tools
          {row.has_credential ? "" : " · no credential"}
        </div>
      </div>
      {!stub && row.state === "active" && (
        <Button
          size="sm"
          variant="ghost"
          onClick={onSuspend}
          data-broker-suspend
        >
          Suspend
        </Button>
      )}
      {!stub && (row.state === "connected" || row.state === "suspended") && (
        <Button
          size="sm"
          variant="ghost"
          onClick={() =>
            onReview({
              kind: "activate",
              row,
              event: row.state === "suspended" ? "resume" : "activate",
            })
          }
          data-broker-activate
        >
          {row.state === "suspended" ? "Resume" : "Activate"}
        </Button>
      )}
      {!stub && (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => onReview({ kind: "revoke", row })}
          data-broker-revoke
        >
          Revoke
        </Button>
      )}
    </li>
  );
}

function AddServerForm({ onDone }: { onDone: () => void }) {
  const configure = useInboxStore((s) => s.configureMcpBrokerConnection);
  const teams = useInboxStore((s) => s.teams) as
    | Array<{ _id: string; name?: string }>
    | undefined;
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [reads, setReads] = useState("");
  const [teamId, setTeamId] = useState("");
  const valid =
    /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(name) &&
    /^https:\/\/\S+$/.test(url);
  return (
    <form
      className="grid gap-2 px-4 py-3 sm:grid-cols-2"
      data-broker-add-form
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid) return;
        configure({
          ...(teamId ? { team_id: teamId } : {}),
          connector_id: name,
          endpoint_url: url,
          read_allowlist: reads
            .split(/[\s,]+/)
            .map((tool) => tool.trim())
            .filter(Boolean),
        });
        onDone();
      }}
    >
      <Input
        placeholder="Name"
        aria-label="Name"
        value={name}
        onChange={(e) => setName(e.target.value)}
      />
      <Input
        placeholder="https://"
        aria-label="Server address"
        value={url}
        onChange={(e) => setUrl(e.target.value)}
      />
      <Input
        placeholder="Read tools"
        aria-label="Read tools"
        value={reads}
        onChange={(e) => setReads(e.target.value)}
      />
      <select
        aria-label="Workspace"
        className="h-9 rounded-md border border-sol-border bg-sol-bg px-2 text-[13px] text-sol-text"
        value={teamId}
        onChange={(e) => setTeamId(e.target.value)}
      >
        <option value="">Personal</option>
        {(teams ?? []).map((team) => (
          <option key={team._id} value={team._id}>
            {team.name ?? "Team"}
          </option>
        ))}
      </select>
      <div className="flex gap-2 sm:col-span-2">
        <Button
          size="sm"
          type="submit"
          disabled={!valid}
          data-broker-add-submit
        >
          Add
        </Button>
        <Button size="sm" variant="ghost" type="button" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

export function McpBrokerSection() {
  const { connections, approvals, ready } = useMcpBroker();
  const decide = useInboxStore((s) => s.decideMcpBrokerCall);
  const setState = useInboxStore((s) => s.setMcpBrokerConnectionState);
  const now = useCoarseNow(30_000);
  const [review, setReview] = useState<Review | null>(null);
  const [adding, setAdding] = useState(false);
  const pendingByConnection = useMemo(() => {
    const counts = new Map<string, number>();
    for (const call of approvals)
      counts.set(call.connection_id, (counts.get(call.connection_id) ?? 0) + 1);
    return counts;
  }, [approvals]);

  return (
    <>
      {approvals.length > 0 && (
        <SettingsSection title="Waiting for approval" icon={Hand}>
          <ul className="divide-y divide-sol-border/60" data-broker-approvals>
            {approvals.map((row) => (
              <ApprovalRow
                key={row._id}
                row={row}
                now={now}
                onApprove={() => setReview({ kind: "approve", call: row })}
                onDeny={() => decide(row._id, "deny", row.call_digest)}
              />
            ))}
          </ul>
        </SettingsSection>
      )}

      <SettingsSection
        title="External MCP servers"
        icon={Server}
        actions={
          !adding && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setAdding(true)}
              data-broker-add
            >
              <Plus className="h-3.5 w-3.5" />
              Add
            </Button>
          )
        }
      >
        {adding && <AddServerForm onDone={() => setAdding(false)} />}
        {connections.length === 0 ? (
          <div
            className="px-4 py-5 text-[13px] text-sol-text-dim"
            data-broker-empty
          >
            {ready ? "No servers" : "Loading"}
          </div>
        ) : (
          <ul className="divide-y divide-sol-border/60" data-broker-connections>
            {connections.map((row) => (
              <ConnectionRow
                key={row._id}
                row={row}
                onReview={setReview}
                onSuspend={() => setState(row._id, "suspend")}
              />
            ))}
          </ul>
        )}
      </SettingsSection>

      {review?.kind === "approve" && (
        <ApproveReview
          call={review.call}
          now={now}
          onClose={() => setReview(null)}
          onConfirm={() => {
            decide(review.call._id, "approve", review.call.call_digest);
            setReview(null);
          }}
        />
      )}
      {review?.kind === "activate" && (
        <SwitchReview
          ledger={brokerConnectionActivateLedger({
            server: review.row.connector_id,
            host: review.row.endpoint_host,
            workspace: review.row.workspace_label,
            readTools: review.row.read_allowlist.length,
          })}
          onClose={() => setReview(null)}
          onConfirm={() => {
            setState(review.row._id, review.event);
            setReview(null);
          }}
        />
      )}
      {review?.kind === "revoke" && (
        <SwitchReview
          ledger={brokerConnectionRevokeLedger({
            server: review.row.connector_id,
            host: review.row.endpoint_host,
            workspace: review.row.workspace_label,
            pending: pendingByConnection.get(review.row._id) ?? 0,
          })}
          onClose={() => setReview(null)}
          onConfirm={() => {
            setState(review.row._id, "revoke");
            setReview(null);
          }}
        />
      )}
    </>
  );
}

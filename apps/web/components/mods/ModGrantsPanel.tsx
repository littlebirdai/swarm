import { useMemo } from "react";
import { useMutation } from "convex/react";
import { toast } from "sonner";
import { api } from "@codecast/convex/convex/_generated/api";
import { useQueryNoThrow } from "../../hooks/useQueryNoThrow";
import { useActiveWorkspaceKey } from "../../hooks/useWorkspaceCollection";
import { useModRows } from "../../lib/mods/useMods";
import { modernButton } from "../ui/modernLook";
import { ConsequentialSwitch } from "../consequential/ConsequentialSwitch";
import {
  ACTION_LABEL,
  approveLedger,
  GRANT_ACTIONS,
  grantRows,
  PHASE_TONE,
  type GrantAction,
  type GrantRow,
  type ListedGrant,
} from "./mod-grants-model";

function Capabilities({ label, list }: { label: string; list: string[] }) {
  return (
    <div className="flex flex-wrap items-center gap-1" data-grant-caps={label}>
      <span className="text-meta text-sol-text-dim">{label}</span>
      {list.length ? (
        list.map((capability) => (
          <span
            key={capability}
            className="rounded-md border border-sol-border px-1.5 py-[1px] font-mono text-meta text-sol-text-muted"
          >
            {capability}
          </span>
        ))
      ) : (
        <span className="text-meta text-sol-text-dim">None</span>
      )}
    </div>
  );
}

function GrantRowView({
  row,
  workspace,
}: {
  row: GrantRow;
  workspace: string;
}) {
  const request = useMutation(api.extGrants.requestInstall);
  const approve = useMutation(api.extGrants.approveGrant);
  const suspend = useMutation(api.extGrants.suspendGrant);
  const resume = useMutation(api.extGrants.resumeGrant);
  const revoke = useMutation(api.extGrants.revokeGrant);
  const uninstall = useMutation(api.extGrants.uninstallGrant);
  const target = { workspace, extension_id: row.extensionId };
  const run = (action: GrantAction) => {
    const write =
      action === "request"
        ? request({
            ...target,
            version_range: ">=0",
            capabilities: row.requested,
          })
        : action === "approve"
          ? approve({ ...target, capabilities: row.requested })
          : action === "suspend"
            ? suspend(target)
            : action === "resume"
              ? resume(target)
              : action === "revoke"
                ? revoke(target)
                : uninstall(target);
    write.catch((error: unknown) =>
      toast.error(error instanceof Error ? error.message : String(error)),
    );
  };
  const button = (action: GrantAction, press: () => void) => {
    const strong = action === "approve" || action === "resume";
    const danger = action === "revoke" || action === "uninstall";
    return (
      <button
        key={action}
        type="button"
        onClick={press}
        data-grant-action={action}
        aria-haspopup={strong ? "dialog" : undefined}
        className={`rounded-md border px-2.5 py-1 text-[12px] transition-colors ${strong ? "border-sol-violet text-sol-violet" : danger ? "border-sol-border text-sol-red" : "border-sol-border text-sol-text-muted hover:text-sol-text"} ${modernButton({ variant: strong ? "soft" : "outline", tone: strong ? "violet" : danger ? "red" : "neutral", size: "sm" })}`}
      >
        {ACTION_LABEL[action]}
      </button>
    );
  };
  return (
    <li
      className="flex flex-col gap-1.5 border-b border-sol-border py-2.5 last:border-b-0"
      data-grant-row={row.extensionId}
    >
      <div className="flex items-center gap-2">
        <span className="font-medium text-sol-text">{row.title}</span>
        <span
          className="rounded-md border px-1.5 py-[1px] text-meta"
          style={{
            color: PHASE_TONE[row.phase],
            borderColor: PHASE_TONE[row.phase],
          }}
          data-grant-phase={row.phase}
        >
          {row.phase}
        </span>
        <span className="ml-auto flex items-center gap-1.5">
          {GRANT_ACTIONS[row.phase].map((action) =>
            action === "approve" || action === "resume" ? (
              <ConsequentialSwitch
                key={action}
                on={false}
                ledger={approveLedger(row, action)}
                onTurnOn={() => run(action)}
                onTurnOff={() => {}}
                trigger={({ press }) => button(action, press)}
              />
            ) : (
              button(action, () => run(action))
            ),
          )}
        </span>
      </div>
      <Capabilities label="Requested" list={row.requested} />
      <Capabilities label="Approved" list={row.approved} />
    </li>
  );
}

export function ModGrantsPanel() {
  const workspace = useActiveWorkspaceKey();
  const mods = useModRows();
  const { data } = useQueryNoThrow(
    api.extGrants.listWorkspaceGrants,
    workspace ? { workspace } : "skip",
  );
  const rows = useMemo(
    () =>
      data && workspace
        ? grantRows(data as ListedGrant[], mods, workspace)
        : [],
    [data, mods, workspace],
  );
  if (!workspace || !rows.length) return null;
  return (
    <section className="mt-8" data-mod-grants>
      <h2 className="mb-2 text-[12px] uppercase tracking-wide text-sol-text-dim">
        Grants
      </h2>
      <ul className="rounded-xl border border-sol-border px-4">
        {rows.map((row) => (
          <GrantRowView key={row.extensionId} row={row} workspace={workspace} />
        ))}
      </ul>
    </section>
  );
}

import { CollabRequestBanner } from "../collab-composer";
import { PermissionStack } from "../permission-card";
import { PermissionProposals, TeammatePermissions } from "./teamProposals";
import { ElicitationCard } from "./elicitation-card";
import type { ApprovalCard } from "../../store/approval-card-actions";

export interface ConversationPermissionDockProps {
  pendingPermissions: any[] | undefined;
  permissionRole: "runner" | "proposer" | null;
  proposalConvId: string | null;
  embedded?: boolean;
}

export function ConversationPermissionDock({
  pendingPermissions,
  permissionRole,
  proposalConvId,
  embedded,
}: ConversationPermissionDockProps) {
  if (!pendingPermissions || pendingPermissions.length === 0) return null;
  const permissions = pendingPermissions.filter(
    (row) => row.kind === "permission",
  );
  const elicitations = (pendingPermissions as ApprovalCard[]).filter(
    ({ question }) => question?.type === "form" || question?.type === "url",
  );

  return (
    <div
      data-cc-permission-dock
      className={`border-t border-sol-border/40 shrink-0 ${embedded ? "-mx-[9999px] px-[9999px]" : ""}`}
    >
      {permissions.length > 0 &&
        permissionRole === "runner" &&
        proposalConvId && (
          <CollabRequestBanner conversationId={proposalConvId} />
        )}
      <div className="conv-col mx-auto px-2 sm:px-3 md:px-4 py-1.5">
        {elicitations.map((card) => (
          <ElicitationCard key={card._id} card={card} />
        ))}
        {permissionRole === "proposer" ? (
          <TeammatePermissions permissions={permissions} />
        ) : (
          <>
            <PermissionProposals permissions={permissions} />
            <PermissionStack permissions={permissions} />
          </>
        )}
      </div>
    </div>
  );
}

import { CollabRequestBanner } from "../collab-composer";
import { PermissionStack } from "../permission-card";
import { PermissionProposals, TeammatePermissions } from "./teamProposals";

export interface ConversationPermissionDockProps {
  pendingPermissions: any[] | undefined;
  permissionRole: "runner" | "proposer" | null;
  proposalConvId: string | null;
  embedded?: boolean;
  onAllowAll?: () => void;
}

export function ConversationPermissionDock({
  pendingPermissions,
  permissionRole,
  proposalConvId,
  embedded,
  onAllowAll,
}: ConversationPermissionDockProps) {
  if (!pendingPermissions || pendingPermissions.length === 0) return null;

  return (
    <div
      data-cc-permission-dock
      className={`border-t border-sol-border/40 shrink-0 ${embedded ? "-mx-[9999px] px-[9999px]" : ""}`}
    >
      {permissionRole === "runner" && proposalConvId && (
        <CollabRequestBanner conversationId={proposalConvId} />
      )}
      <div className="conv-col mx-auto px-2 sm:px-3 md:px-4 py-1.5">
        {permissionRole === "proposer" ? (
          <TeammatePermissions permissions={pendingPermissions as any} />
        ) : (
          <>
            <PermissionProposals permissions={pendingPermissions as any} />
            <PermissionStack
              permissions={pendingPermissions as any}
              onAllowAll={onAllowAll}
            />
          </>
        )}
      </div>
    </div>
  );
}

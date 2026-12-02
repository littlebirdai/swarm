import { useContext, useMemo } from "react";
import { isAskTool } from "@codecast/render/toolKinds";
import { isConvexId } from "../../store/inboxStore";
import { viewerCommandsSession } from "../../store/inbox/utils/session-classify";
import type { TeamProposalRole } from "../../hooks/useTeamProposals";
import {
  useSyncMyTeamSuggestions,
  useSyncPendingSuggestions,
} from "../../hooks/useGuestSuggestions";
import {
  DecisionStepperContext,
  usePendingDecisionItems,
} from "../../hooks/useDecisionQueue";
import { usePendingPermissions } from "../../hooks/useSyncPendingPermissions";
import { PERMISSION_SKIP_TOOLS } from "../permission-card";
import type { ConversationData } from "./types";

const TEAM_HIDDEN_VISIBILITIES = ["summary", "minimal", "private"];

export interface ConversationPermissionsInput {
  conversation: ConversationData | null | undefined;
  currentUserId: string | undefined;
  deferredQueriesEnabled: boolean;
}

export function useConversationPermissions({
  conversation,
  currentUserId,
  deferredQueriesEnabled,
}: ConversationPermissionsInput) {
  const conv = conversation as any;
  const canAnswerSession = viewerCommandsSession(conv, currentUserId);
  const proposalConvId =
    conversation?._id && isConvexId(String(conversation._id))
      ? String(conversation._id)
      : null;
  const proposalRole = !proposalConvId
    ? null
    : canAnswerSession
      ? ("owner" as const)
      : (conv?.access_level === "team" &&
            !TEAM_HIDDEN_VISIBILITIES.includes(conv?.team_visibility)) ||
          conv?.access_level === "owner"
        ? ("teammate" as const)
        : null;
  const proposalOwnerName =
    conv?.user?.name || conv?.user?.email?.split("@")[0] || "the owner";
  const teamProposals = useMemo<TeamProposalRole>(
    () =>
      proposalConvId && proposalRole
        ? {
            conversationId: proposalConvId,
            role: proposalRole,
            ownerName: proposalOwnerName,
          }
        : null,
    [proposalConvId, proposalRole, proposalOwnerName],
  );
  const isRunner = !!currentUserId && String(conv?.user_id) === currentUserId;
  const permissionRole =
    !proposalConvId || !currentUserId
      ? null
      : isRunner
        ? ("runner" as const)
        : ("proposer" as const);
  useSyncPendingSuggestions(
    proposalConvId ?? "",
    proposalRole === "owner",
    currentUserId ?? null,
  );
  useSyncMyTeamSuggestions(
    proposalConvId ?? "",
    currentUserId ?? null,
    !!proposalConvId && !isRunner,
  );

  const convexId =
    conversation?._id && isConvexId(conversation._id) ? conversation._id : null;
  const pendingPermissionsRaw = usePendingPermissions(
    convexId,
    deferredQueriesEnabled,
    permissionRole === "proposer",
  );
  const pendingPermissions = pendingPermissionsRaw?.filter(
    (p: any) =>
      (p.kind === "permission" && !PERMISSION_SKIP_TOOLS.has(p.tool_name)) ||
      p.question?.type === "form" ||
      p.question?.type === "url",
  );
  const permissionsHoldComposer =
    !!(pendingPermissions && pendingPermissions.length > 0) &&
    permissionRole !== "proposer";
  const hasAskUserQuestion =
    pendingPermissionsRaw?.some((p: any) => isAskTool(p.tool_name)) ?? false;
  const decisionStepper = useContext(DecisionStepperContext);
  const pendingDecisions = usePendingDecisionItems(convexId);
  const pendingDecision = pendingDecisions[0] ?? null;
  const decisionItem = pendingDecision ?? decisionStepper?.item ?? null;

  return {
    canAnswerSession,
    proposalConvId,
    teamProposals,
    permissionRole,
    pendingPermissions,
    permissionsHoldComposer,
    hasAskUserQuestion,
    decisionStepper,
    pendingDecisions,
    decisionItem,
  };
}

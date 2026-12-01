import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { promptDigest } from "@codecast/edge-contract";

export function pendingApprovalCardDigest(cardId: string) {
  return promptDigest({ prompt_id: cardId, kind: "permission" });
}

export function pendingApprovalCard(
  conversationId: Id<"conversations">,
  cardId: Id<"pending_permissions">,
) {
  return {
    _id: cardId,
    _creationTime: 1,
    conversation_id: conversationId,
    session_id: "provider-session",
    run_id: "approval-run",
    request_key: String(cardId),
    class: "plain" as const,
    action_key: "read",
    aspects: [],
    owner_device_id: "fixture-device",
    owner_user_id: "o".repeat(32) as Id<"users">,
    team_id: null,
    policy_version: { team: 0, user: 0, device: 0 },
    arguments_preview: "",
    status: "pending" as const,
    created_at: 1,
    answerer: { can_answer: true, name: "Session owner" },
    remember_allow: [],
    prompt_digest: pendingApprovalCardDigest(cardId),
  };
}

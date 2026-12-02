import type { ReactNode } from "react";
import {
  HostedApprovalCard,
  HostedApprovalPending,
  HostedApprovalSettled,
} from "../../components/conversation/HostedApprovalCard";
import {
  PermissionAskCard,
  PermissionRecordLine,
} from "../../components/conversation/PermissionAsk";
import type { QueueItem } from "../decisionQueue";

export interface HostedTailCardInput {
  decisionItem: QueueItem | null;
  inlineApproval: boolean;
  runAsk: boolean;
  runningPermission: { question: string } | null;
  hostedSettledAnswer: string | null;
  hostedCardPending: boolean;
}

export function hostedTailCard({
  decisionItem,
  inlineApproval,
  runAsk,
  runningPermission,
  hostedSettledAnswer,
  hostedCardPending,
}: HostedTailCardInput): ReactNode {
  if (inlineApproval && decisionItem) {
    return runAsk ? (
      <PermissionAskCard key={decisionItem.key} item={decisionItem} />
    ) : (
      <HostedApprovalCard key={decisionItem.key} item={decisionItem} keys />
    );
  }
  if (runningPermission) {
    return (
      <PermissionRecordLine
        question={runningPermission.question}
        outcome="running"
        className="pt-4"
      />
    );
  }
  if (!decisionItem && hostedSettledAnswer) {
    return <HostedApprovalSettled label={hostedSettledAnswer} />;
  }
  if (!decisionItem && hostedCardPending) return <HostedApprovalPending />;
  return null;
}

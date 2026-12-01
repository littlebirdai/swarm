import { useContext, useRef } from "react";
import { Button } from "../../ui/button";
import { renderAssistantBody } from "../../../lib/renderAssistantBody";
import { usePendingPermissions } from "../../../hooks/useSyncPendingPermissions";
import {
  findQuestionCard,
  promptAnswererLabel,
  submitApprovalAnswer,
} from "../../../store/approval-card-actions";
import { useInboxStore } from "../../../store/inboxStore";
import { ModernAskCard } from "../ModernAsk";
import { ModernPlanMode } from "./ModernPlanMode";
import type { ToolCall, ToolResult } from "../types";
import { DecisionStepperContext } from "../../../hooks/useDecisionQueue";
import { useNumberedOptionKeys } from "../../../hooks/use-numbered-option-keys";
import { OptionKeyBadge } from "../../option-key-badge";

const ignore = () => {};

export function FencedPlanApproval({
  tool,
  result,
  plan,
  conversationId,
}: {
  tool: ToolCall;
  result?: ToolResult;
  plan: string;
  conversationId?: string;
}) {
  const rows = usePendingPermissions(conversationId, !result);
  const address = findQuestionCard(rows ?? [], tool.id);
  const answered = address?.answer_pending === true;
  const stepper = useContext(DecisionStepperContext);
  const scope = useRef<HTMLDivElement>(null);
  const open =
    !result && !!address && !answered && address.answerer?.can_answer !== false;
  const answer = (behavior: "allow" | "deny") => {
    if (!address) return;
    submitApprovalAnswer(
      useInboxStore.getState(),
      address._id,
      behavior === "allow"
        ? { type: "option", option_id: "approve" }
        : { type: "deny" },
    );
  };
  useNumberedOptionKeys(
    [{ onPick: () => answer("allow") }, { onPick: () => answer("deny") }],
    {
      enabled: open,
      triage:
        !!conversationId &&
        stepper?.item?.conversationId === conversationId &&
        stepper.item.source !== "decide",
      scope,
      identity: address?._id ?? "",
    },
  );
  if (!open)
    return (
      <ModernPlanMode
        enter={false}
        plan={plan}
        result={result}
        waiting={false}
        sent={answered}
        pendingCount={0}
        onStart={ignore}
        onRequestChanges={ignore}
      />
    );
  return (
    <div ref={scope} className="contents" data-numbered-options>
      <ModernAskCard
        kicker="Plan"
        question="Start on this plan?"
        aside={promptAnswererLabel(address.answerer)}
        data-cc-plan-approval
      >
        {plan && (
          <div
            data-cc-prose
            className="rounded-card border border-sol-border bg-[var(--cc-m-tint)] px-4 py-3 text-sol-text prose prose-invert prose-sm max-w-none"
          >
            {renderAssistantBody(plan)}
          </div>
        )}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="md"
            variant="primary"
            onClick={() => answer("allow")}
          >
            <OptionKeyBadge n={1} />
            Approve plan
          </Button>
          <Button
            type="button"
            size="md"
            variant="outline"
            onClick={() => answer("deny")}
          >
            <OptionKeyBadge n={2} />
            Reject plan
          </Button>
        </div>
      </ModernAskCard>
    </div>
  );
}

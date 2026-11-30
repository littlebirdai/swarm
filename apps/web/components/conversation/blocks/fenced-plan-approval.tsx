import { Button } from "../../ui/button";
import { renderAssistantBody } from "../../../lib/renderAssistantBody";
import { useFencedPromptAddresses } from "../../../hooks/use-sync-fenced-prompt-addresses";
import {
  findToolCallPromptAddress,
  promptAnswererLabel,
  submitFencedPromptAnswer,
} from "../../../store/fenced-prompt-answer";
import { useInboxStore } from "../../../store/inboxStore";
import { ModernAskCard } from "../ModernAsk";
import { ModernPlanMode } from "./ModernPlanMode";
import type { ToolCall, ToolResult } from "../types";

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
  const { rows } = useFencedPromptAddresses(conversationId, !result);
  const address = findToolCallPromptAddress(rows, tool.id, "permission");
  const answered = !!address && (!!address.submitted || !!address.accepted);
  if (
    result ||
    !address ||
    answered ||
    address.feedAbsent ||
    address.answerer?.can_answer === false
  )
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
  const answer = (behavior: "allow" | "deny") =>
    submitFencedPromptAnswer(useInboxStore.getState(), address, { behavior });
  return (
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
          Approve plan
        </Button>
        <Button
          type="button"
          size="md"
          variant="outline"
          onClick={() => answer("deny")}
        >
          Reject plan
        </Button>
      </div>
    </ModernAskCard>
  );
}

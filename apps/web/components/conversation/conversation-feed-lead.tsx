import type { ReactNode } from "react";
import { ErrorBoundary } from "../ErrorBoundary";
import { ThreadSuggestions } from "../org/SuggestionSet";
import { GitDiffPanel } from "./blocks/turnBlocks";

export interface ConversationFeedLeadProps {
  conversationId: string | null;
  gitDiff:
    | { git_diff?: string | null; git_diff_staged?: string | null }
    | null
    | undefined;
  diffExpanded: boolean;
  leadNode: ReactNode;
  leadPinned: boolean | undefined;
}

const PINNED_LEAD_STYLE = {
  borderColor: "color-mix(in srgb, var(--sol-border) 22%, transparent)",
};

export function ConversationFeedLead({
  conversationId,
  gitDiff,
  diffExpanded,
  leadNode,
  leadPinned,
}: ConversationFeedLeadProps) {
  const pinned = !!leadNode && !!leadPinned;
  return (
    <>
      {diffExpanded &&
        gitDiff &&
        (gitDiff.git_diff?.trim() || gitDiff.git_diff_staged?.trim()) && (
          <GitDiffPanel
            gitDiff={gitDiff.git_diff}
            gitDiffStaged={gitDiff.git_diff_staged}
          />
        )}
      {pinned && (
        <div
          className="shrink-0 border-b"
          style={PINNED_LEAD_STYLE}
          data-lead-pinned
        >
          {leadNode}
        </div>
      )}
      {conversationId && !pinned && (
        <ErrorBoundary name="ThreadSuggestions" level="inline" fallback={null}>
          <ThreadSuggestions conversationId={conversationId} />
        </ErrorBoundary>
      )}
    </>
  );
}

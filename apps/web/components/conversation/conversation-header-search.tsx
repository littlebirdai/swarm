import type { RefObject } from "react";
import { Loader2 } from "lucide-react";
import { askSideQuestion } from "../../lib/sideAnswers";

export interface ConversationHeaderSearchProps {
  conversationId: string;
  guest: boolean;
  highlightQuery?: string;
  isLocalSearchOpen: boolean;
  localSearchInputRef: RefObject<HTMLInputElement | null>;
  localSearchQuery: string;
  onLocalSearchQueryChange: (query: string) => void;
  onClearHighlight: () => void;
  onPrevMatch: () => void;
  onNextMatch: () => void;
  searchStatus: "idle" | "searching" | "done" | "error";
  matchCount: number;
  currentMatchIndex: number;
  onOpenAskPanel: () => void;
}

export function ConversationHeaderSearch({
  conversationId,
  guest,
  highlightQuery,
  isLocalSearchOpen,
  localSearchInputRef,
  localSearchQuery,
  onLocalSearchQueryChange,
  onClearHighlight,
  onPrevMatch,
  onNextMatch,
  searchStatus,
  matchCount,
  currentMatchIndex,
  onOpenAskPanel,
}: ConversationHeaderSearchProps) {
  if (!highlightQuery && !isLocalSearchOpen) return null;

  return (
    <div
      data-cc-keep
      className="flex items-center gap-1 px-2 py-1 rounded text-xs bg-amber-200/50 dark:bg-amber-800/30 text-amber-800 dark:text-amber-200"
    >
      <svg
        className="w-3 h-3 shrink-0"
        fill="none"
        viewBox="0 0 24 24"
        stroke="currentColor"
      >
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={2}
          d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
        />
      </svg>
      {isLocalSearchOpen ? (
        <input
          ref={localSearchInputRef}
          type="text"
          value={localSearchQuery}
          onChange={(e) => onLocalSearchQueryChange(e.target.value)}
          onKeyDown={(e) => {
            const { key, isComposing, keyCode } = e.nativeEvent;
            if (isComposing || keyCode === 229) return;
            if (key === "Escape") onClearHighlight();
            if (key === "Enter") {
              e.preventDefault();
              e.shiftKey ? onPrevMatch() : onNextMatch();
            }
          }}
          placeholder="Search messages..."
          data-cc-conv-search-input
          className="bg-transparent border-none outline-none text-xs placeholder:text-amber-600/50 dark:placeholder:text-amber-400/50"
          autoFocus
        />
      ) : (
        <span className="max-w-[100px] truncate">{highlightQuery}</span>
      )}
      {searchStatus === "searching" && (
        <Loader2 className="w-3 h-3 shrink-0 animate-spin opacity-70" />
      )}
      {matchCount > 0 && (
        <>
          <span className="text-meta opacity-70 ml-1 tabular-nums whitespace-nowrap">
            {currentMatchIndex + 1}/{matchCount}
          </span>
          <button
            onClick={onPrevMatch}
            className="p-0.5 hover:bg-amber-300/50 dark:hover:bg-amber-700/40 rounded transition-colors"
            title="Previous match (Shift+Enter)"
          >
            <svg
              className="w-3 h-3"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M5 15l7-7 7 7"
              />
            </svg>
          </button>
          <button
            onClick={onNextMatch}
            className="p-0.5 hover:bg-amber-300/50 dark:hover:bg-amber-700/40 rounded transition-colors"
            title="Next match (Enter)"
          >
            <svg
              className="w-3 h-3"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M19 9l-7 7-7-7"
              />
            </svg>
          </button>
        </>
      )}
      {matchCount === 0 && highlightQuery && searchStatus === "done" && (
        <span className="text-meta opacity-70 ml-1 whitespace-nowrap">
          No matches
        </span>
      )}
      {searchStatus === "error" && (
        <span className="text-meta ml-1 whitespace-nowrap text-sol-red">
          Search failed
        </span>
      )}
      {isLocalSearchOpen && !guest && localSearchQuery.trim().length > 2 && (
        <button
          onClick={() => {
            void askSideQuestion(conversationId, localSearchQuery);
            onClearHighlight();
            onOpenAskPanel();
          }}
          className="ml-1 px-1 rounded text-meta font-medium whitespace-nowrap hover:bg-amber-300/50 dark:hover:bg-amber-700/40 transition-colors"
          title="Ask this session instead of searching it"
        >
          Ask
        </button>
      )}
      <button
        onClick={onClearHighlight}
        className="p-0.5 hover:bg-amber-300/50 dark:hover:bg-amber-700/40 rounded transition-colors ml-1"
        title="Clear search"
      >
        <svg
          className="w-3 h-3"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M6 18L18 6M6 6l12 12"
          />
        </svg>
      </button>
    </div>
  );
}

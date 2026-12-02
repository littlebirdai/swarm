import type { Dispatch, SetStateAction } from "react";
import { useRouter } from "next/navigation";
import {
  RefreshCw as PaletteRestart,
  Copy as PaletteCopy,
  Search as PaletteSearch,
  MessageCircleQuestion as PaletteAsk,
  Eye as PaletteEye,
  Pin as PalettePin,
  GitBranch as PaletteBranch,
  Rows3 as PaletteRows,
} from "lucide-react";
import { usePaletteSessionCommands } from "../../lib/paletteSessionCommands";
import { repoCommitsHref, repoTreeHref } from "../../lib/repoView";
import { DENSITY_OPTIONS } from "../../lib/conversationDensity";
import type { sessionRepository } from "../../lib/repoNavigation";
import type { StickyMessage } from "./conversation-sticky-prompt";
import type { ConversationDensity } from "./types";

type PaletteCommand = Parameters<typeof usePaletteSessionCommands>[1][number];

export interface ConversationPaletteInput {
  conversationId: string | undefined;
  cloudPalette: PaletteCommand[];
  isOwner: boolean;
  hasLocalAgent: boolean;
  onRestart: () => void;
  profilePinned: boolean;
  onTogglePin: () => void;
  onCopyAll: () => void;
  onCopyResume: (target: "claude" | "codex") => Promise<void>;
  hasTmux: boolean;
  onCopyTmux: () => void;
  onOpenAsk: () => void;
  onOpenSearch: () => void;
  showThinking: boolean;
  hasAnyThinking: boolean;
  setShowThinking: Dispatch<SetStateAction<boolean>>;
  showSessionContext: boolean;
  minimalStyle: boolean;
  stickyDisabled: boolean;
  updateUI: (patch: {
    show_session_context?: boolean;
    sticky_headers_disabled?: boolean;
  }) => void;
  setStickyMsgVisible: (visible: boolean) => void;
  setActiveStickyMsg: (value: StickyMessage | null) => void;
  codeRepository: ReturnType<typeof sessionRepository> | null;
  gitBranch: string | null | undefined;
  diffExpanded: boolean;
  setDiffExpanded: Dispatch<SetStateAction<boolean>>;
  onToggleMap: () => void;
  density: ConversationDensity;
  setDensity: (density: ConversationDensity) => void;
}

export function useConversationPaletteCommands({
  conversationId,
  cloudPalette,
  isOwner,
  hasLocalAgent,
  onRestart,
  profilePinned,
  onTogglePin,
  onCopyAll,
  onCopyResume,
  hasTmux,
  onCopyTmux,
  onOpenAsk,
  onOpenSearch,
  showThinking,
  hasAnyThinking,
  setShowThinking,
  showSessionContext,
  minimalStyle,
  stickyDisabled,
  updateUI,
  setStickyMsgVisible,
  setActiveStickyMsg,
  codeRepository,
  gitBranch,
  diffExpanded,
  setDiffExpanded,
  onToggleMap,
  density,
  setDensity,
}: ConversationPaletteInput): void {
  const codeRouter = useRouter();
  usePaletteSessionCommands(conversationId, [
    ...cloudPalette,
    {
      key: "view_restart",
      label: "Restart session",
      icon: PaletteRestart,
      available: !!isOwner && hasLocalAgent,
      run: onRestart,
    },
    {
      key: "view_profile_pin",
      label: profilePinned
        ? "Unpin from public profile"
        : "Pin to public profile",
      icon: PalettePin,
      available: !!isOwner,
      run: onTogglePin,
    },
    {
      key: "view_copy_all",
      label: "Copy all messages",
      icon: PaletteCopy,
      run: onCopyAll,
    },
    {
      key: "view_resume_claude",
      label: "Copy Claude resume command",
      icon: PaletteCopy,
      available: hasLocalAgent,
      run: () => {
        void onCopyResume("claude");
      },
    },
    {
      key: "view_resume_codex",
      label: "Copy Codex resume command",
      icon: PaletteCopy,
      available: hasLocalAgent,
      run: () => {
        void onCopyResume("codex");
      },
    },
    {
      key: "view_tmux",
      label: "Copy tmux attach command",
      icon: PaletteCopy,
      available: hasTmux,
      run: onCopyTmux,
    },
    {
      key: "view_ask",
      label: "Ask this session…",
      icon: PaletteAsk,
      shortcutAction: "conv.ask",
      available: true,
      run: onOpenAsk,
    },
    {
      key: "view_search",
      label: "Search in conversation",
      icon: PaletteSearch,
      run: onOpenSearch,
    },
    {
      key: "view_thinking",
      label: showThinking ? "Hide thinking" : "Show thinking",
      icon: PaletteEye,
      shortcutAction: "conv.toggleThinking",
      available: hasAnyThinking,
      run: () => setShowThinking((s) => !s),
    },
    {
      key: "view_context",
      label: showSessionContext
        ? "Hide schedule and plan"
        : "Show schedule and plan",
      icon: PaletteEye,
      available: minimalStyle,
      run: () => updateUI({ show_session_context: !showSessionContext }),
    },
    {
      key: "view_sticky",
      label: stickyDisabled
        ? "Enable sticky headers"
        : "Disable sticky headers",
      icon: PalettePin,
      run: () => {
        updateUI({ sticky_headers_disabled: !stickyDisabled });
        setStickyMsgVisible(false);
        setActiveStickyMsg(null);
      },
    },
    {
      key: "view_source",
      label: "Browse repository source",
      icon: PaletteBranch,
      available: !!codeRepository,
      run: () => {
        if (codeRepository)
          codeRouter.push(repoTreeHref(codeRepository, gitBranch || "HEAD"));
      },
    },
    {
      key: "view_history",
      label: "Browse commit history",
      icon: PaletteBranch,
      available: !!codeRepository,
      run: () => {
        if (codeRepository)
          codeRouter.push(repoCommitsHref(codeRepository, gitBranch || "HEAD"));
      },
    },
    {
      key: "view_diff",
      label: diffExpanded ? "Hide git diff" : "Show git diff",
      icon: PaletteBranch,
      available: !!gitBranch,
      run: () => setDiffExpanded((s) => !s),
    },
    {
      key: "view_branches",
      label: "Branch map",
      icon: PaletteBranch,
      shortcutAction: "conv.toggleTree",
      available: !!isOwner,
      run: onToggleMap,
    },
    {
      key: "view_density",
      label: "Cycle message density",
      icon: PaletteRows,
      shortcutAction: "conv.cycleDensity",
      run: () =>
        setDensity(
          DENSITY_OPTIONS[
            (DENSITY_OPTIONS.findIndex((o) => o.value === density) + 1) %
              DENSITY_OPTIONS.length
          ].value,
        ),
    },
  ]);
}

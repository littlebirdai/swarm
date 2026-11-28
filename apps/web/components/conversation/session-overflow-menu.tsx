import { useMemo } from "react";
import Link from "next/link";
import {
  ArrowRightLeft,
  Cpu,
  FolderTree,
  Forward,
  Headphones,
  MessageCircleQuestion as PaletteAsk,
  Split,
} from "lucide-react";
import { toast } from "sonner";
import { sessionRoomKey } from "@codecast/calls/callRoomKeys";
import { openFiles } from "../../lib/filesPane";
import { openForwardToChat } from "../../lib/forwardToChat";
import { DENSITY_OPTIONS } from "../../lib/conversationDensity";
import type { UsageData } from "../../lib/messageReducer";
import { copyToClipboard, shareOrigin } from "../../lib/utils";
import { filesHref } from "../../lib/vault/vaultHref";
import { useInboxStore } from "../../store/inboxStore";
import { toggleSessionsLikeFirst } from "../../store/undoActions";
import { CloudAgentMenuItems } from "../cloudAgents";
import type { CloudAgentActions } from "../cloudAgents/sessionAgent";
import { HeaderPinMenuItem } from "../anchor/AnchorPanel";
import { MenuKeyCaps, ShortcutTooltip } from "../KeyboardShortcutsHelp";
import { UsageDisplay } from "../UsageDisplay";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { SessionAccountLine } from "./SessionAccountLabel";
import { HandoffSessionLink } from "./SessionHandoff";
import {
  ConversationAgeMenuItems,
  ConversationTaskStatsMenuItem,
  DensityMenuOptions,
} from "./sessionChrome";
import type {
  ConversationData,
  ConversationDensity,
  HandoffLinkDetails,
} from "./types";

export interface SessionOverflowMenuProps {
  conversation: ConversationData;
  guest: boolean;
  isOwner: boolean;
  effectiveIsOwner: boolean;
  modernStyle: boolean;
  simpleViewPref: boolean;
  minimalStyle: boolean;
  showSessionContext: boolean;
  stickyDisabled: boolean;
  diffExpanded: boolean;
  density: ConversationDensity;
  hasAnyThinking: boolean;
  showThinking: boolean;
  hasLocalAgent: boolean;
  isHeaderRestarting: boolean;
  chatOn: boolean;
  callsAvailable: boolean;
  tmuxSession?: string;
  filePathBase?: string | null;
  parentLinkId?: string | null;
  handedOffFrom: HandoffLinkDetails | null;
  handedOffTo: HandoffLinkDetails | null;
  latestUsage?: UsageData;
  cloudAgentActions: CloudAgentActions;
  convLink: (id: string) => string;
  navigateToSession: (id: string) => void;
  onCopyLink: () => void;
  onCopyTmuxAttach: () => void;
  onCopyAll: () => void;
  onCopyResumeCommand: (agent: "claude" | "codex") => Promise<void>;
  onOpenSearch: () => void;
  onOpenAskPanel: () => void;
  onSetDensity: (density: ConversationDensity) => void;
  onToggleThinking: () => void;
  onToggleStickyHeaders: () => void;
  onToggleSessionContext: () => void;
  onToggleDiff: () => void;
  onTogglePublicProfilePin: () => void;
  onRestartSession: () => void;
  onOpenSessionControl: () => void;
  onToggleMap: () => void;
}

export function SessionOverflowMenu({
  conversation,
  guest,
  isOwner,
  effectiveIsOwner,
  modernStyle,
  simpleViewPref,
  minimalStyle,
  showSessionContext,
  stickyDisabled,
  diffExpanded,
  density,
  hasAnyThinking,
  showThinking,
  hasLocalAgent,
  isHeaderRestarting,
  chatOn,
  callsAvailable,
  tmuxSession,
  filePathBase,
  parentLinkId,
  handedOffFrom,
  handedOffTo,
  latestUsage,
  cloudAgentActions,
  convLink,
  navigateToSession,
  onCopyLink,
  onCopyTmuxAttach,
  onCopyAll,
  onCopyResumeCommand,
  onOpenSearch,
  onOpenAskPanel,
  onSetDensity,
  onToggleThinking,
  onToggleStickyHeaders,
  onToggleSessionContext,
  onToggleDiff,
  onTogglePublicProfilePin,
  onRestartSession,
  onOpenSessionControl,
  onToggleMap,
}: SessionOverflowMenuProps) {
  const subagentChildren = conversation?.child_conversations;
  const subagentMenuSig = useMemo(() => {
    if (!subagentChildren) return "";
    let sig = "";
    for (const c of subagentChildren)
      if (c.is_subagent) sig += `${c._id}\u0000${c.title ?? ""}\n`;
    return sig;
  }, [subagentChildren]);
  const subagentMenuItems = useMemo(() => {
    if (!subagentMenuSig) return null;
    const subagents = subagentMenuSig
      .slice(0, -1)
      .split("\n")
      .map((row) => {
        const sep = row.indexOf("\u0000");
        return { _id: row.slice(0, sep), title: row.slice(sep + 1) };
      });
    return (
      <>
        <DropdownMenuItem
          disabled
          className="text-mark uppercase tracking-wider text-sol-text-dim"
        >
          Subagents ({subagents.length})
        </DropdownMenuItem>
        {subagents.map((child) => (
          <DropdownMenuItem key={child._id} asChild>
            <Link href={convLink(child._id)} className="text-xs">
              <svg
                className="w-3 h-3 mr-1.5 text-sol-cyan flex-shrink-0"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M13 7l5 5m0 0l-5 5m5-5H6"
                />
              </svg>
              <span className="truncate">{child.title}</span>
            </Link>
          </DropdownMenuItem>
        ))}
      </>
    );
  }, [subagentMenuSig, convLink]);

  const DensityIcon = DENSITY_OPTIONS.find((o) => o.value === density)!.icon;

  const menuTrigger = (
    <DropdownMenuTrigger asChild>
      <button
        data-cc-keep
        aria-label="Session menu"
        className="p-1 rounded hover:bg-sol-bg-alt text-sol-text-dim hover:text-sol-text-secondary transition-colors modern:p-0 modern:w-7 modern:h-7 modern:inline-flex modern:items-center modern:justify-center modern:rounded-control"
      >
        <svg
          className="w-3.5 h-3.5 modern:w-4 modern:h-4"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M12 5v.01M12 12v.01M12 19v.01M12 6a1 1 0 110-2 1 1 0 010 2zm0 7a1 1 0 110-2 1 1 0 010 2zm0 7a1 1 0 110-2 1 1 0 010 2z"
          />
        </svg>
      </button>
    </DropdownMenuTrigger>
  );

  return (
    <DropdownMenu>
      {modernStyle ? (
        <ShortcutTooltip label="Session menu" side="bottom">
          {menuTrigger}
        </ShortcutTooltip>
      ) : (
        menuTrigger
      )}
      <DropdownMenuContent align="end">
        <DropdownMenuLabel className="text-mark uppercase tracking-wide text-sol-text-dim">
          Copy
        </DropdownMenuLabel>
        <DropdownMenuItem onSelect={onCopyLink}>
          <svg
            className="w-3 h-3 mr-1.5"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1"
            />
          </svg>
          Copy link
          <MenuKeyCaps action="conv.copyLink" />
        </DropdownMenuItem>
        {!guest && conversation?.short_id && (
          <DropdownMenuItem
            onSelect={() => {
              setTimeout(() => {
                copyToClipboard(conversation.short_id!)
                  .then(() => toast.success("ID copied"))
                  .catch(() => toast.error("Failed to copy"));
              });
            }}
          >
            <svg
              className="w-3 h-3 mr-1.5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M7 20l4-16m2 16l4-16M6 9h14M4 15h14"
              />
            </svg>
            Copy ID (
            <span className="modern:font-mono">{conversation.short_id}</span>)
          </DropdownMenuItem>
        )}
        {!guest && tmuxSession && (
          <DropdownMenuItem onSelect={() => setTimeout(onCopyTmuxAttach)}>
            <svg
              className="w-3 h-3 mr-1.5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M8 9l3 3-3 3m5 0h3M5 20h14a2 2 0 002-2V6a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z"
              />
            </svg>
            Copy tmux attach
          </DropdownMenuItem>
        )}
        {!guest && simpleViewPref && conversation?.git_branch && (
          <DropdownMenuItem
            onSelect={() => {
              setTimeout(() => {
                copyToClipboard(conversation.git_branch!)
                  .then(() => toast.success("Branch copied"))
                  .catch(() => toast.error("Failed to copy"));
              });
            }}
          >
            <svg
              className="w-3 h-3 mr-1.5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M7 7a2 2 0 100-4 2 2 0 000 4zm0 0v6m0 0a2 2 0 100 4 2 2 0 000-4zm10-6a2 2 0 100-4 2 2 0 000 4zm0 0a5 5 0 01-5 5h-2"
              />
            </svg>
            Copy branch (
            <span className="modern:font-mono">{conversation.git_branch}</span>)
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={() => onCopyAll()}>
          <svg
            className="w-3 h-3 mr-1.5"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"
            />
          </svg>
          Copy all messages
        </DropdownMenuItem>
        {hasLocalAgent && (
          <>
            <DropdownMenuItem
              onSelect={() => setTimeout(() => onCopyResumeCommand("claude"))}
            >
              <svg
                className="w-3 h-3 mr-1.5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M8 9l3 3-3 3m5 0h3M5 20h14a2 2 0 002-2V6a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z"
                />
              </svg>
              Copy Claude resume
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => setTimeout(() => onCopyResumeCommand("codex"))}
            >
              <svg
                className="w-3 h-3 mr-1.5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M8 9l3 3-3 3m5 0h3M5 20h14a2 2 0 002-2V6a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z"
                />
              </svg>
              Copy Codex resume
            </DropdownMenuItem>
          </>
        )}
        {!guest && chatOn && (
          <DropdownMenuItem
            onSelect={() =>
              setTimeout(() =>
                openForwardToChat({
                  url: `${shareOrigin()}/conversation/${conversation?._id}`,
                  label: "session",
                }),
              )
            }
          >
            <Forward className="w-3 h-3 mr-1.5" />
            Send to chat
          </DropdownMenuItem>
        )}
        {!guest && <CloudAgentMenuItems actions={cloudAgentActions} />}
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="text-mark uppercase tracking-wide text-sol-text-dim">
          View
        </DropdownMenuLabel>
        <DropdownMenuItem onSelect={() => setTimeout(onOpenSearch)}>
          <svg
            className="w-3 h-3 mr-1.5"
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
          Search in conversation
        </DropdownMenuItem>
        {!guest && (
          <DropdownMenuItem onSelect={() => setTimeout(onOpenAskPanel)}>
            <PaletteAsk className="w-3 h-3 mr-1.5" />
            Ask this session…
            <MenuKeyCaps action="conv.ask" />
          </DropdownMenuItem>
        )}
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <DensityIcon className="w-3 h-3 mr-1.5" />
            View density
            <MenuKeyCaps action="conv.cycleDensity" />
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-72">
            <DensityMenuOptions
              density={density}
              setDensity={onSetDensity}
              guest={guest}
            />
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        {filePathBase && !guest && (
          <DropdownMenuItem
            onSelect={() =>
              setTimeout(() =>
                openFiles(
                  filesHref({
                    localPath: filePathBase,
                  }),
                ),
              )
            }
          >
            <FolderTree className="w-3 h-3 mr-1.5" />
            Browse project files
          </DropdownMenuItem>
        )}
        {hasAnyThinking && (
          <DropdownMenuItem onClick={onToggleThinking}>
            {showThinking ? "Hide thinking" : "Show thinking"}
            <MenuKeyCaps action="conv.toggleThinking" />
          </DropdownMenuItem>
        )}
        {!guest && (
          <DropdownMenuItem onClick={onToggleStickyHeaders}>
            {stickyDisabled
              ? "Enable sticky headers"
              : "Disable sticky headers"}
          </DropdownMenuItem>
        )}
        {minimalStyle && (
          <DropdownMenuItem onClick={onToggleSessionContext}>
            {showSessionContext
              ? "Hide schedule and plan"
              : "Show schedule and plan"}
          </DropdownMenuItem>
        )}
        {!guest && conversation.git_branch && (
          <DropdownMenuItem onClick={onToggleDiff}>
            {diffExpanded ? "Hide git diff" : "Show git diff"}
            <MenuKeyCaps action="conv.toggleDiff" />
          </DropdownMenuItem>
        )}
        {(isOwner || (effectiveIsOwner && conversation?.session_id)) && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="text-mark uppercase tracking-wide text-sol-text-dim">
              Session
            </DropdownMenuLabel>
            <SessionAccountLine conversationId={conversation?._id} />
          </>
        )}
        {!guest && callsAvailable && conversation?._id && (
          <DropdownMenuItem
            onSelect={() => {
              const roomKey = sessionRoomKey(String(conversation._id));
              void import("../../lib/calls/huddleStart").then((m) =>
                m.requestHuddleStart({
                  roomKey,
                  hint: "Talk to this session — what you say reaches the agent as you speak",
                }),
              );
            }}
          >
            <Headphones className="w-3 h-3 mr-1.5" />
            Huddle with this session
          </DropdownMenuItem>
        )}
        {isOwner && (
          <DropdownMenuItem
            onSelect={() =>
              setTimeout(() =>
                useInboxStore.getState().openSessionRename(conversation),
              )
            }
          >
            <svg
              className="w-3 h-3 mr-1.5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"
              />
            </svg>
            Rename
            <MenuKeyCaps action="session.rename" />
          </DropdownMenuItem>
        )}
        {isOwner && (
          <DropdownMenuItem
            onSelect={() => {
              toggleSessionsLikeFirst([conversation._id], "favorite");
            }}
          >
            <svg
              className={`w-3 h-3 mr-1.5 ${conversation.is_favorite ? "text-amber-400" : ""}`}
              fill={conversation.is_favorite ? "currentColor" : "none"}
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"
              />
            </svg>
            {conversation.is_favorite
              ? "Remove from favorites"
              : "Add to favorites"}
            <MenuKeyCaps action="conv.favorite" />
          </DropdownMenuItem>
        )}
        {isOwner && (
          <DropdownMenuItem onSelect={onTogglePublicProfilePin}>
            <svg
              className={`w-3 h-3 mr-1.5 ${conversation.profile_pinned_at ? "text-sol-cyan" : ""}`}
              fill={conversation.profile_pinned_at ? "currentColor" : "none"}
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M16 4v6l3 3v2H5v-2l3-3V4M9 19h6m-3 0v3"
              />
            </svg>
            {conversation.profile_pinned_at
              ? "Unpin from public profile"
              : "Pin to public profile"}
          </DropdownMenuItem>
        )}
        {!guest && conversation?._id && (
          <HeaderPinMenuItem sessionId={conversation._id} />
        )}
        {effectiveIsOwner && hasLocalAgent && (
          <DropdownMenuItem
            disabled={isHeaderRestarting}
            onSelect={() => {
              setTimeout(() => onRestartSession());
            }}
          >
            <svg
              className={`w-3 h-3 mr-1.5 text-orange-400 ${isHeaderRestarting ? "animate-spin" : ""}`}
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
              />
            </svg>
            {isHeaderRestarting ? "Restarting…" : "Restart session"}
          </DropdownMenuItem>
        )}
        {isOwner && (
          <DropdownMenuItem
            className="hidden sm:flex"
            onSelect={() => {
              setTimeout(() => onOpenSessionControl(), 0);
            }}
          >
            <Cpu className="w-3 h-3 mr-1.5 text-sol-violet" />
            Model, agent, fork, hand off…
          </DropdownMenuItem>
        )}
        {!guest &&
          (parentLinkId ||
            handedOffFrom ||
            handedOffTo ||
            conversation.forked_from_details ||
            (conversation.fork_children?.length ?? 0) > 0 ||
            conversation.forked_from) && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="text-mark uppercase tracking-wide text-sol-text-dim">
                Lineage
              </DropdownMenuLabel>
              {parentLinkId && (
                <DropdownMenuItem asChild>
                  <Link href={convLink(parentLinkId)}>
                    View parent conversation
                  </Link>
                </DropdownMenuItem>
              )}
              {handedOffFrom && (
                <DropdownMenuItem asChild>
                  <HandoffSessionLink
                    details={handedOffFrom}
                    compact
                    convLink={convLink}
                    navigateToSession={navigateToSession}
                    className="flex items-center gap-1.5"
                  >
                    <ArrowRightLeft className="w-3 h-3 shrink-0 text-sol-cyan" />
                    <span className="shrink-0">Handed off from</span>
                  </HandoffSessionLink>
                </DropdownMenuItem>
              )}
              {handedOffTo && (
                <DropdownMenuItem asChild>
                  <HandoffSessionLink
                    details={handedOffTo}
                    compact
                    convLink={convLink}
                    navigateToSession={navigateToSession}
                    className="flex items-center gap-1.5"
                  >
                    <ArrowRightLeft className="w-3 h-3 shrink-0 text-sol-cyan" />
                    <span className="shrink-0">Continued in</span>
                  </HandoffSessionLink>
                </DropdownMenuItem>
              )}
              {conversation.forked_from_details && (
                <DropdownMenuItem asChild>
                  <Link
                    href={
                      conversation.forked_from_details.share_token
                        ? `/share/${conversation.forked_from_details.share_token}`
                        : convLink(
                            conversation.forked_from_details.conversation_id,
                          )
                    }
                  >
                    <svg
                      className="w-3 h-3 mr-1.5 text-purple-400"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M8 7v8a2 2 0 002 2h6M8 7V5a2 2 0 012-2h4.586a1 1 0 01.707.293l4.414 4.414a1 1 0 01.293.707V15a2 2 0 01-2 2h-2M8 7H6a2 2 0 00-2 2v10a2 2 0 002 2h8a2 2 0 002-2v-2"
                      />
                    </svg>
                    Forked from @{conversation.forked_from_details.username}
                  </Link>
                </DropdownMenuItem>
              )}
              {((conversation.fork_children &&
                conversation.fork_children.length > 0) ||
                conversation.forked_from) && (
                <DropdownMenuItem onClick={onToggleMap}>
                  <Split className="w-3 h-3 mr-1.5 text-sol-cyan" />
                  Branch map
                  <MenuKeyCaps action="conv.toggleTree" />
                </DropdownMenuItem>
              )}
            </>
          )}
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="text-mark uppercase tracking-wide text-sol-text-dim">
          Stats
        </DropdownMenuLabel>
        <ConversationAgeMenuItems
          startedAt={conversation.started_at}
          endedAt={
            cloudAgentActions.cloud
              ? conversation.messages?.at(-1)?.timestamp
              : undefined
          }
          messageCount={conversation.message_count}
        />
        {!guest &&
          ((conversation.fork_count ?? 0) > 0 ||
            (conversation.fork_children?.length ?? 0) > 0 ||
            (conversation.compaction_count ?? 0) > 0 ||
            subagentMenuItems) && (
            <>
              {((conversation.fork_count ?? 0) > 0 ||
                (conversation.fork_children?.length ?? 0) > 0) && (
                <DropdownMenuItem disabled>
                  <Split className="w-3 h-3 mr-1.5 text-sol-cyan" />
                  {conversation.fork_count ||
                    conversation.fork_children?.length ||
                    0}{" "}
                  fork
                  {(conversation.fork_count ||
                    conversation.fork_children?.length ||
                    0) === 1
                    ? ""
                    : "s"}
                </DropdownMenuItem>
              )}
              {(conversation.compaction_count ?? 0) > 0 && (
                <DropdownMenuItem disabled>
                  <svg
                    className="w-3 h-3 mr-1.5 text-amber-500"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10"
                    />
                  </svg>
                  {conversation.compaction_count} compaction
                  {conversation.compaction_count === 1 ? "" : "s"}
                </DropdownMenuItem>
              )}
              {subagentMenuItems}
            </>
          )}
        {!guest && conversation?._id && (
          <ConversationTaskStatsMenuItem conversationId={conversation._id} />
        )}
        {!guest && latestUsage && (
          <>
            <DropdownMenuSeparator />
            <div className="px-2 py-1.5">
              <UsageDisplay usage={latestUsage} />
            </div>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

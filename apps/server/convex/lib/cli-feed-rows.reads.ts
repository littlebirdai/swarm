import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../functions";
import type {
  cliSessionClassifier,
  RecencyRank,
} from "../cliSessionClassifier";
import type { WorkState } from "../inboxFilters";
import { formatSlugAsTitle } from "./conversationBasics";
import { scopeLabels, type ReadScope } from "./sessionSearchScope";
import { remoteInputFields } from "./watch-adopt.state";

export type FeedRow = {
  id: string;
  session_id: string;
  title: string;
  subtitle: string | null;
  project_path: string | null;
  updated_at: string;
  message_count: number;
  agent_type?: string;
  is_live?: boolean;
  agent_status?: string;
  work_state?: WorkState;
  is_killed?: boolean;
  is_completed?: boolean;
  recency_rank?: RecencyRank;
  is_pinned?: boolean;
  user?: { name: string | null; email: string | null };
  // Second-party owner (the member responsible for steering), when set.
  owner?: { name: string | null; email: string | null };
  owned_by_me?: boolean;
  preview: Array<{
    line: number;
    role: string;
    content: string;
    tool_calls_count?: number;
    tool_results_count?: number;
  }>;
  // Last few real prose messages — what the session is doing NOW. The head
  // preview alone misrepresents long sessions by their founding prompt.
  tail?: Array<{ line: number; role: string; content: string }>;
  idle_summary?: string;
  recent_files?: string[];
  worktree?: string;
  git_branch?: string;
  machine?: string;
  last_activity_at?: string;
  workspace?: string;
  team?: string;
  can_tell: boolean;
  watch_only: boolean;
  execution_protocol_state?: string;
  watch_adopt_phase?: string;
};

export type FeedConversation = Doc<"conversations">;
export type FeedClassifier = ReturnType<typeof cliSessionClassifier>;

export type FeedRowState = Awaited<ReturnType<FeedClassifier["rowFields"]>>;

export function sessionEtagParts(
  conv: FeedConversation,
  state: FeedRowState,
  contentVisible: boolean,
) {
  return [
    conv._id,
    conv.updated_at,
    conv.message_count ?? 0,
    conv.title ?? null,
    conv.subtitle ?? null,
    conv.idle_summary ?? null,
    conv.status ?? null,
    conv.inbox_pinned_at ?? null,
    state,
    conv.inbox_killed_at ?? null,
    conv.thread_state_status ?? null,
    conv.settle_verdict ?? null,
    conv.settle_verdict_at ?? null,
    conv.has_pending_messages ?? null,
    conv.session_error ?? null,
    conv.pending_api_error ?? null,
    conv.inbox_dismissed_at ?? null,
    conv.inbox_snoozed_until ?? null,
    conv.owner_user_id ?? null,
    conv.owner_device_id ?? null,
    conv.worktree_name ?? null,
    conv.worktree_status ?? null,
    conv.git_branch ?? null,
    conv.recent_files ?? null,
    conv.execution_protocol_state ?? null,
    conv.watch_adopt?.phase ?? null,
    contentVisible,
  ];
}

export async function buildFeedRows(
  ctx: QueryCtx,
  {
    scope,
    user,
    authUserId,
    classifier,
    conversations,
  }: {
    scope: ReadScope;
    user: Doc<"users">;
    authUserId: Id<"users">;
    classifier: FeedClassifier;
    conversations: FeedConversation[];
  },
): Promise<FeedRow[]> {
  const teamUserMap = scope.userById;
  const results: FeedRow[] = [];

  const remoteInputRows = await Promise.all(
    conversations.map((conv) => remoteInputFields(ctx, conv)),
  );

  // Machine label per unique (runner, device) pair, so a card names the
  // machine a session runs on. A session on another machine cannot be the
  // author of local working-tree edits — without this line agents guess.
  const deviceLabels = new Map<string, string>();
  for (const conv of conversations) {
    const devId = (conv as any).owner_device_id as string | undefined;
    if (!devId) continue;
    const key = `${conv.user_id.toString()}:${devId}`;
    if (deviceLabels.has(key)) continue;
    const device = await ctx.db
      .query("devices")
      .withIndex("by_user_device", (q: any) =>
        q.eq("user_id", conv.user_id).eq("device_id", devId),
      )
      .first();
    if (device?.label) deviceLabels.set(key, device.label);
  }

  // Only load messages for conversations in the final result set, and only
  // for sessions whose content the caller may read: a teammate's session
  // shared as a summary shows its title and summary, never its messages.
  for (const [rowIndex, conv] of conversations.entries()) {
    const readsContent = scope.contentVisible(conv);
    const messages = readsContent
      ? await ctx.db
          .query("messages")
          .withIndex("by_conversation_id", (q) =>
            q.eq("conversation_id", conv._id),
          )
          .order("asc")
          .take(6)
      : [];

    let firstUserMessage = "";
    for (const msg of messages) {
      const hasToolResults = msg.tool_results && msg.tool_results.length > 0;
      if (msg.role === "user" && !hasToolResults) {
        const text = msg.content?.trim();
        if (text) {
          firstUserMessage = text.slice(0, 120);
          if (text.length > 120) firstUserMessage += "...";
          break;
        }
      }
    }

    const title =
      conv.title ||
      firstUserMessage ||
      (conv.slug ? formatSlugAsTitle(conv.slug) : null) ||
      "New Session";

    const preview: Array<{
      line: number;
      role: string;
      content: string;
      tool_calls_count?: number;
      tool_results_count?: number;
    }> = [];

    let lineNum = 0;
    for (const msg of messages) {
      lineNum++;
      if (msg.role === "user") {
        const hasToolResults = msg.tool_results && msg.tool_results.length > 0;
        if (!hasToolResults && msg.content?.trim()) {
          let content = msg.content.trim();
          if (content.length > 200) content = content.slice(0, 200) + "...";
          preview.push({
            line: lineNum,
            role: "user",
            content,
          });
        }
      } else if (msg.role === "assistant" && preview.length > 0) {
        let content = msg.content?.trim() || "";
        if (!content) continue;
        if (content.length > 60) content = content.slice(0, 60) + "...";
        preview.push({
          line: lineNum,
          role: "assistant",
          content,
          tool_calls_count: msg.tool_calls?.length,
          tool_results_count: msg.tool_results?.length,
        });
        if (preview.length >= 6) break;
      }
    }

    // Activity tail: newest real prose (user text or assistant text), with
    // ordinals that line up with `swarm read <id> <line>`. Skipped for rows
    // short enough that the head preview already covers them.
    const headPreview = preview.slice(0, 2);
    const headMaxLine =
      headPreview.length > 0 ? headPreview[headPreview.length - 1].line : 0;
    const totalMessages = conv.message_count || 0;
    const recentMsgs = readsContent
      ? await ctx.db
          .query("messages")
          .withIndex("by_conversation_id", (q) =>
            q.eq("conversation_id", conv._id),
          )
          .order("desc")
          .take(12)
      : [];
    const lastActivityAt = recentMsgs[0]?.timestamp;
    const tail: Array<{ line: number; role: string; content: string }> = [];
    for (let i = 0; i < recentMsgs.length && tail.length < 2; i++) {
      const msg = recentMsgs[i];
      const line = Math.max(1, totalMessages - i);
      if (line <= headMaxLine) break;
      if (msg.role !== "user" && msg.role !== "assistant") continue;
      if (msg.tool_results && msg.tool_results.length > 0) continue;
      const text = msg.content?.trim();
      if (!text) continue;
      // Collapse whitespace: the tail is a one-line snippet on a card, and
      // raw newlines from long assistant turns would break the card layout.
      const flat = text.replace(/\s+/g, " ");
      tail.unshift({
        line,
        role: msg.role,
        content: flat.length > 200 ? flat.slice(0, 200) + "..." : flat,
      });
    }

    const owner =
      teamUserMap.get(conv.user_id.toString()) ||
      (conv.user_id.toString() === authUserId.toString() ? user : null);
    const isOwnConv = conv.user_id.toString() === authUserId.toString();

    // Second-party owner display (distinct from `owner` above, which is the
    // RUNNER — historical local name). Owner docs are usually teammates and
    // already loaded; fall back to a direct get for cross-team edge cases.
    const sessionOwnerId = (conv as any).owner_user_id?.toString();
    let sessionOwner: { name: string | null; email: string | null } | undefined;
    if (sessionOwnerId) {
      const ownerDoc =
        teamUserMap.get(sessionOwnerId) ||
        (sessionOwnerId === authUserId.toString()
          ? user
          : await ctx.db.get((conv as any).owner_user_id as Id<"users">));
      if (ownerDoc)
        sessionOwner = {
          name: ownerDoc.name || null,
          email: ownerDoc.email || null,
        };
    }

    results.push({
      id: conv._id,
      session_id: conv.session_id,
      title,
      subtitle: conv.subtitle || null,
      project_path: conv.project_path || null,
      updated_at: new Date(conv.updated_at).toISOString(),
      message_count: conv.message_count || 0,
      agent_type: conv.agent_type,
      ...(await classifier.rowFields(conv)),
      is_pinned: !!conv.inbox_pinned_at,
      user:
        !isOwnConv && owner
          ? { name: owner.name || null, email: owner.email || null }
          : undefined,
      ...(sessionOwner ? { owner: sessionOwner } : {}),
      ...(sessionOwnerId === authUserId.toString()
        ? { owned_by_me: true }
        : {}),
      // With a tail present the head shrinks to the goal + first reply; a
      // short row (no tail beyond the head) keeps the old 4-message preview.
      preview: tail.length > 0 ? headPreview : preview.slice(0, 4),
      ...(tail.length > 0 ? { tail } : {}),
      ...(conv.idle_summary ? { idle_summary: conv.idle_summary } : {}),
      ...(readsContent && conv.recent_files && conv.recent_files.length > 0
        ? { recent_files: conv.recent_files }
        : {}),
      ...((conv as any).worktree_name &&
      (conv as any).worktree_status !== "merged" &&
      (conv as any).worktree_status !== "archived"
        ? { worktree: (conv as any).worktree_name }
        : {}),
      ...(conv.git_branch ? { git_branch: conv.git_branch } : {}),
      ...((conv as any).owner_device_id &&
      deviceLabels.get(
        `${conv.user_id.toString()}:${(conv as any).owner_device_id}`,
      )
        ? {
            machine: deviceLabels.get(
              `${conv.user_id.toString()}:${(conv as any).owner_device_id}`,
            ),
          }
        : {}),
      ...(lastActivityAt
        ? { last_activity_at: new Date(lastActivityAt).toISOString() }
        : {}),
      ...scopeLabels(scope, conv),
      ...remoteInputRows[rowIndex],
    });
  }

  return results;
}

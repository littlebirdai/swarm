// One list of notification types for every surface that renders one. The
// notifications page and the bell carried byte-identical copies of these maps
// and of the click router, which is how three chat types reached the table and
// rendered with a blank label, a default colour, no filter tab, and a click that
// fell through to the inbox.
//
// The server's list lives in convex/notificationRouter.ts; a convex test asserts
// the schema, the router and the preference map agree. This is the client half.
import { agentDisplayName } from "@codecast/agent-clients/agentClients";

export type NotificationKind = "done" | "needs_you" | "failed";

export const NOTIFICATION_KINDS: NotificationKind[] = [
  "done",
  "needs_you",
  "failed",
];

export const showsAgentIcon = (n: {
  type: string;
  conversation?: unknown;
  actor_user_id?: unknown;
  actor_avatar?: unknown;
}): boolean => Boolean(n.conversation && !n.actor_user_id && !n.actor_avatar);

export const typeLabels: Record<string, string> = {
  done: "done",
  needs_you: "needs you",
  failed: "failed",
};

export type NotificationTone = "green" | "orange" | "red";

export const typeTones: Record<string, NotificationTone> = {
  done: "green",
  needs_you: "orange",
  failed: "red",
};

/** Who a notification is FROM. A snapshot on the row (Slack person, anonymous
 *  commenter, session-typed line) wins over the live user, which for Slack
 *  inbound is the workspace bridge rather than who posted. A line a session
 *  typed is FROM the session (`actor_session`, notifications.list): it wears
 *  the session's agent mark, never the photo of the human it ran as. */
export function notificationActor(n: {
  actor?: {
    name?: string;
    github_username?: string;
    github_avatar_url?: string;
  } | null;
  actor_name?: string;
  actor_avatar?: string;
  actor_session?: { id: string; agent_type: string } | null;
}): {
  name: string | undefined;
  avatar: string | undefined;
  session: { id: string; agent_type: string } | null;
} {
  const session = n.actor_session ?? null;
  return {
    name: n.actor_name || n.actor?.name || n.actor?.github_username,
    avatar: session ? undefined : n.actor_avatar || n.actor?.github_avatar_url,
    session,
  };
}

export const agentNames: Record<string, string> = {
  claude_code: "claude",
  codex: "codex",
  codex_cli: "codex",
  cursor: "cursor",
  gemini: "gemini",
  opencode: "opencode",
  pi: "pi",
  grok: "grok",
  muse: "muse",
  antigravity: "antigravity",
};

export function notificationTypeLabel(
  type: string,
  _agentType?: string | null,
): string {
  return typeLabels[type] || type.replace(/_/g, " ");
}

/** Who a session notification is from: the short agent name, and for an
 *  agent that has none (the hosted assistant) its display name, never the
 *  raw agent type. */
export function notificationAgentName(agentType: string): string {
  return agentNames[agentType] ?? agentDisplayName(agentType);
}

/** Display label for the session a notification belongs to: title, else project basename. */
export function sessionLabel(
  conversation:
    | { title?: string; project_path?: string; agent_type?: string }
    | null
    | undefined,
): string | null {
  if (!conversation) return null;
  if (conversation.title) return conversation.title;
  if (conversation.project_path) {
    const parts = conversation.project_path.split("/");
    return (
      parts[parts.length - 1] ||
      parts[parts.length - 2] ||
      conversation.project_path
    );
  }
  return null;
}

/**
 * Where a notification's entity opens, given the entity it names and — for
 * chat, which addresses a position inside a page — the message it points at.
 * Returns null when the entity has no page of its own and the caller should fall
 * back to the conversation or the inbox.
 *
 * The chat shape mirrors convex/chatText.ts `chatPermalink`, so the bell, the
 * push payload and the CLI all name the same URL.
 */
export function notificationRoute(
  entityType: string | undefined,
  entityId: string | undefined,
  chatMessageId?: string,
): string | null {
  if (!entityType || !entityId) return null;
  const simple: Record<string, string> = {
    task: "/tasks/",
    doc: "/docs/",
    plan: "/plans/",
  };
  if (simple[entityType]) return `${simple[entityType]}${entityId}`;
  if (entityType === "chat_channel") {
    return chatMessageId
      ? `/chat/${entityId}?m=${chatMessageId}`
      : `/chat/${entityId}`;
  }
  if (entityType === "device") return "/settings/devices";
  if (entityType === "machine")
    return `/resources?offload=${encodeURIComponent(entityId)}`;
  if (entityType === "team") return "/settings/team";
  if (entityType === "passkey") return "/settings/accounts";
  if (entityType === "metric_watch")
    return `/ops/metrics/${encodeURIComponent(entityId)}`;
  if (entityType === "deploy")
    return `/deploys?deploy=${encodeURIComponent(entityId)}`;
  if (entityType === "org_role") return `/org/${entityId}`;
  // A place in a repository: `owner/repo#12` is a pull request, `owner/repo@sha`
  // a commit — the two pages a code comment is read on.
  if (entityType === "code") {
    const pr = entityId.match(/^([^#@]+)#(\d+)$/);
    if (pr) return `/pr/${pr[1]}/${pr[2]}`;
    const commit = entityId.match(/^([^#@]+)@([0-9a-f]+)$/i);
    if (commit) return `/commit/${commit[1]}/${commit[2]}`;
    return null;
  }
  return null;
}

/** The URL a notification lands on — for opening it in a new tab, where the
 *  in-app store navigation can't reach. Lives beside the route builder it
 *  wraps, and out of the row component: a module that exports a component and
 *  a helper breaks Fast Refresh (lib/__tests__/fastRefreshBoundaries.guard). */
export function notificationHref(n: {
  link?: string;
  entity_type?: string;
  entity_id?: string;
  chat_message_id?: string;
  conversation_id?: string;
}): string {
  if (n.link) return n.link;
  return (
    notificationRoute(n.entity_type, n.entity_id, n.chat_message_id) ??
    (n.conversation_id ? `/conversation/${n.conversation_id}` : "/inbox")
  );
}

/** The notification list's own clock: seconds for the newest rows, a date once
 *  a row is older than a week. */
export function timeAgo(timestamp: number): string {
  const seconds = Math.floor((Date.now() - timestamp) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(timestamp).toLocaleDateString();
}

export function mergeNotificationSettingsPatch(
  target: Record<string, any>,
  patch: Record<string, any>,
): void {
  const prefs = patch.notification_preferences;
  Object.assign(
    target,
    prefs
      ? {
          ...patch,
          notification_preferences: {
            ...(target.notification_preferences ?? {}),
            ...prefs,
          },
        }
      : patch,
  );
}

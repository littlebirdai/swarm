import { teamMembersOf } from "../../../lib/activeTeam";
import { useCurrentUser } from "../../../hooks/useCurrentUser";
import { useInboxStore } from "../../../store/inboxStore";
import { useCallback } from "react";
import { AvatarImg } from "../../../lib/avatarCache";
import { Switch } from "../../../components/ui/switch";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import {
  Bell,
  BellOff,
  Users,
  Laptop,
  Mail,
  MessagesSquare,
} from "lucide-react";
import {
  SettingsOptionGroup,
  SettingsPanel,
  SettingsRow,
  SettingsSection,
} from "../../../components/settings/ui";
import { useOsPermission } from "../../../hooks/useOsPermissions";
import { PermissionRow } from "../../../components/permissions/PermissionRow";
import { peopleOf } from "@codecast/team/memberKind";

/* This device's OS-level permission (System Settings / browser site
 * permission) — a separate axis from the in-app prefs below: with it off,
 * every banner silently vanishes no matter what the switches say. */
function DevicePermissionRow() {
  const { readiness, refresh } = useOsPermission("notifications");
  return (
    <PermissionRow
      kind="notifications"
      readiness={readiness}
      onChange={refresh}
    />
  );
}

type NotifType = "done" | "needs_you" | "failed" | "email_notifications";

const NOTIF_SECTIONS = [
  {
    title: "Kinds",
    icon: Bell,
    items: [
      {
        key: "done" as NotifType,
        label: "Done",
        desc: "When an agent finishes work for you",
      },
      {
        key: "needs_you" as NotifType,
        label: "Needs you",
        desc: "When a session, decision, task, or teammate needs your action",
      },
      {
        key: "failed" as NotifType,
        label: "Failed",
        desc: "When a run, check, or delivery fails",
      },
    ],
  },
] as const;

const AGENT_COMMENT_LEVELS = [
  {
    value: "needs_person",
    label: "When they need you",
    description:
      "Blockers, handoffs and verdicts, and comments that @mention you. Progress notes stay on the task.",
  },
  {
    value: "all",
    label: "Everything",
    description:
      "Every agent comment on a task you follow, progress notes included.",
  },
  {
    value: "none",
    label: "Never",
    description:
      "Only people and @mentions reach you. The task page keeps the agent's record.",
  },
];

const DEFAULT_PREFS = {
  done: true,
  needs_you: true,
  failed: true,
  email_notifications: true,
};

export default function NotificationsSettingsPage() {
  const { user } = useCurrentUser();
  const teamMembers = useInboxStore(teamMembersOf);

  const prefs = user?.notification_preferences;
  const enabled = user?.notifications_enabled ?? false;
  const mutedMembers: Id<"users">[] = (user as any)?.muted_members ?? [];
  const machineWidePresence = (user as any)?.machine_wide_presence ?? true;

  const getPref = useCallback(
    (key: NotifType) => {
      return (prefs as any)?.[key] ?? DEFAULT_PREFS[key];
    },
    [prefs],
  );

  // Every switch goes through the store (updateNotificationSettings): it
  // flips now, holds over pushes, and a refusal puts it back with a toast.
  const updatePrefs = useInboxStore((s) => s.updateNotificationSettings);

  const handleGlobalToggle = useCallback(
    (value: boolean) => {
      updatePrefs({ notifications_enabled: value });
    },
    [updatePrefs],
  );

  const handleToggleMachinePresence = useCallback(
    (value: boolean) => {
      updatePrefs({ machine_wide_presence: value });
    },
    [updatePrefs],
  );

  const handleToggleType = useCallback(
    (type: NotifType) => {
      const current = { ...DEFAULT_PREFS, ...prefs };
      updatePrefs({
        notification_preferences: {
          ...current,
          [type]: !((current as any)[type] ?? true),
        },
      });
    },
    [prefs, updatePrefs],
  );

  const handleToggleMute = useCallback(
    (memberId: Id<"users">) => {
      const isMuted = mutedMembers.includes(memberId);
      updatePrefs({
        muted_members: isMuted
          ? mutedMembers.filter((id) => id !== memberId)
          : [...mutedMembers, memberId],
      });
    },
    [mutedMembers, updatePrefs],
  );

  const agentCommentLevel =
    (prefs as any)?.task_agent_comments ?? "needs_person";
  const setAgentCommentLevel = useCallback(
    (level: string) => {
      updatePrefs({
        notification_preferences: {
          ...DEFAULT_PREFS,
          ...prefs,
          task_agent_comments: level,
        },
      });
    },
    [prefs, updatePrefs],
  );

  if (!user) return null;

  type TeamMember = {
    _id: Id<"users">;
    name?: string | null;
    email?: string | null;
    github_avatar_url?: string | null;
    title?: string | null;
  };
  const otherMembers = peopleOf(teamMembers as any[]).filter(
    (m) => m._id !== user._id,
  ) as TeamMember[];

  return (
    <SettingsPanel>
      <SettingsSection
        title="Delivery"
        icon={enabled ? Bell : BellOff}
        description={
          enabled
            ? "Push notifications are on."
            : "All push notifications are off. Email keeps its own switch below."
        }
        actions={
          <Switch
            checked={enabled}
            onCheckedChange={handleGlobalToggle}
            aria-label="Push notifications"
          />
        }
      >
        <DevicePermissionRow />
        {/* Email digest — its own channel, deliberately not gated behind the
            push toggle: the unsubscribe link in every digest lands here. */}
        <SettingsRow
          icon={Mail}
          label="Email me what I miss"
          description="When you're away, one email batches unseen items needing you — mentions, comments, chat, and pending decisions — and never while you're at the keyboard."
          alignTop
        >
          <Switch
            checked={getPref("email_notifications")}
            onCheckedChange={() => handleToggleType("email_notifications")}
            aria-label="Email me what I miss"
          />
        </SettingsRow>
        {/* Presence source for phone-push routing */}
        {enabled && (
          <SettingsRow
            icon={Laptop}
            label="Wait until I'm away from my computer"
            description="Hold phone pushes while your computer sees any keyboard or mouse activity, not just activity in Codecast (machine-wide detection currently works on macOS only). Pushes arrive a few minutes after you step away, and always within an hour."
            alignTop
          >
            <Switch
              checked={machineWidePresence}
              onCheckedChange={handleToggleMachinePresence}
              aria-label="Wait until I'm away from my computer"
            />
          </SettingsRow>
        )}
      </SettingsSection>

      {enabled && (
        <>
          {NOTIF_SECTIONS.map((section) => (
            <SettingsSection
              key={section.title}
              title={section.title}
              icon={section.icon}
            >
              {section.items.map((item) => (
                <SettingsRow
                  key={item.key}
                  label={item.label}
                  description={item.desc}
                >
                  <Switch
                    checked={getPref(item.key)}
                    onCheckedChange={() => handleToggleType(item.key)}
                    aria-label={item.label}
                  />
                </SettingsRow>
              ))}
            </SettingsSection>
          ))}

          {/* The Threads inbox is its own channel: not a push, a list you
              read. What an agent writes on a task mostly belongs to the
              board; this picks how much of it reaches the list. */}
          <SettingsSection
            title="Threads"
            icon={MessagesSquare}
            description="Which agent comments on tasks you follow land in your Threads inbox. Comments from people, and any comment that @mentions you, always do."
            padded
          >
            <SettingsOptionGroup
              label="Agent comments in Threads"
              value={agentCommentLevel}
              onChange={setAgentCommentLevel}
              options={AGENT_COMMENT_LEVELS}
            />
          </SettingsSection>

          {/* Per-member muting */}
          {otherMembers && otherMembers.length > 0 && (
            <SettingsSection
              title="Team Members"
              icon={Users}
              description="Mute notifications from specific team members."
            >
              {otherMembers.map((member) => {
                const isMuted = mutedMembers.includes(member._id);
                return (
                  <SettingsRow
                    key={member._id}
                    label={
                      <span className="flex items-center gap-3">
                        <AvatarImg
                          src={member.github_avatar_url}
                          alt=""
                          className="h-7 w-7 rounded-full"
                          fallback={
                            <span className="flex h-7 w-7 items-center justify-center rounded-full bg-sol-bg-highlight">
                              <span className="text-xs font-medium text-sol-text">
                                {member.name?.[0]?.toUpperCase() || "?"}
                              </span>
                            </span>
                          }
                        />
                        <span className="min-w-0">
                          <span className="block truncate">
                            {member.name || member.email}
                          </span>
                          {member.title && (
                            <span className="block text-xs text-sol-text-muted">
                              {member.title}
                            </span>
                          )}
                        </span>
                      </span>
                    }
                  >
                    {isMuted && (
                      <span className="text-xs text-sol-orange">Muted</span>
                    )}
                    <Switch
                      checked={!isMuted}
                      onCheckedChange={() => handleToggleMute(member._id)}
                      aria-label={`Notifications from ${member.name || member.email}`}
                    />
                  </SettingsRow>
                );
              })}
            </SettingsSection>
          )}
        </>
      )}
    </SettingsPanel>
  );
}

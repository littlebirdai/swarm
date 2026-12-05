import { memo, useMemo, useState } from "react";
import Link from "next/link";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useLocation } from "react-router";
import { useTrackedStore } from "../../store/inboxStore";
import { teamMembersOf } from "../../lib/activeTeam";
import { sessionsWakeSig } from "../../store/inbox/state/wake-signatures";
import { cleanTitle } from "../../lib/conversationProcessor";
import { sessionLivenessState } from "../../lib/liveness";
import { SimpleAvatar } from "../ui/simple-primitives";

const VISIBLE_PEOPLE = 5;

type SidebarPerson = {
  id: string;
  name: string;
  isYou: boolean;
  working: boolean;
  subtitle: string | null;
  lastAt: number;
};

export const SimplePeopleSection = memo(function SimplePeopleSection({
  isNarrow,
  onMobileClose,
}: {
  isNarrow: boolean;
  onMobileClose?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const location = useLocation();
  const activePersonId = useMemo(() => {
    if (!location.pathname.startsWith("/team/activity")) return null;
    return new URLSearchParams(location.search).get("person");
  }, [location.pathname, location.search]);

  const s = useTrackedStore([
    (st) => st.clientState.ui?.active_team_id,
    (st) => st.currentUser?._id,
    (st) => st.teams,
    (st) => teamMembersOf(st),
    (st) => sessionsWakeSig(st.sessions),
  ]);

  const teamId = s.clientState.ui?.active_team_id;
  const teamName = useMemo(() => {
    if (!teamId) return null;
    const found = (s.teams ?? []).find(
      (t: { _id?: string; name?: string }) => String(t._id) === String(teamId),
    );
    return found?.name ?? "Team";
  }, [s.teams, teamId]);

  const people = useMemo<SidebarPerson[]>(() => {
    const members = teamMembersOf(s);
    if (!teamId || members.length === 0) return [];
    const meId = s.currentUser?._id ? String(s.currentUser._id) : null;
    const byUser = new Map<
      string,
      { working: boolean; title: string | null; updatedAt: number }
    >();
    for (const sess of Object.values(s.sessions)) {
      if (!sess || sess.is_subagent) continue;
      const uid = sess.user_id ? String(sess.user_id) : null;
      if (!uid) continue;
      const live = sessionLivenessState(sess);
      const isWorking =
        live === "active" ||
        live === "blocked" ||
        sess.agent_status === "working" ||
        sess.agent_status === "permission_blocked";
      const ts = sess.updated_at ?? 0;
      const title = cleanTitle(sess.title || sess.last_user_message || "");
      const prev = byUser.get(uid);
      if (
        !prev ||
        (isWorking && !prev.working) ||
        (isWorking === prev.working && ts > prev.updatedAt)
      ) {
        byUser.set(uid, {
          working: isWorking,
          title: title || null,
          updatedAt: ts,
        });
      }
    }

    const list: SidebarPerson[] = members
      .map((m: any) => {
        const id = String(m.user_id ?? m._id ?? "");
        const name = String(m.name || m.email || "Teammate");
        const stat = byUser.get(id);
        return {
          id,
          name,
          isYou: !!meId && id === meId,
          working: stat?.working ?? false,
          subtitle: stat?.working ? stat.title : null,
          lastAt: stat?.updatedAt ?? 0,
        };
      })
      .filter((p) => p.id.length > 0);

    list.sort((a, b) => {
      if (a.isYou !== b.isYou) return a.isYou ? -1 : 1;
      if (a.working !== b.working) return a.working ? -1 : 1;
      if (a.lastAt !== b.lastAt) return b.lastAt - a.lastAt;
      return a.name.localeCompare(b.name);
    });
    return list;
  }, [s, teamId]);

  if (isNarrow || !teamId || people.length === 0) return null;

  const shown = expanded ? people : people.slice(0, VISIBLE_PEOPLE);
  const hiddenCount = Math.max(0, people.length - shown.length);

  return (
    <div data-simple-people-section className="mt-3">
      <div className="flex min-h-[24px] items-center px-[18px] text-meta font-medium text-sol-text-dim">
        <span className="truncate">
          {teamName ? `${teamName} · People` : "People"}
        </span>
      </div>
      <div className="flex flex-col gap-0.5 px-2">
        {shown.map((p) => {
          const active = activePersonId === p.id;
          return (
            <Link
              key={p.id}
              href={`/team/activity?person=${encodeURIComponent(p.id)}`}
              onClick={onMobileClose}
              aria-current={active ? "page" : undefined}
              className="group flex min-w-0 items-start gap-2.5 rounded-[6px] px-2.5 py-1.5 text-left transition-colors"
              style={{
                background: active ? "var(--cs-selected)" : undefined,
              }}
            >
              <SimpleAvatar
                name={p.name}
                size={20}
                presence={p.working}
                ringColor="var(--cs-side)"
                className="mt-0.5"
              />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5 text-ui leading-5">
                  <span
                    className={`truncate ${
                      p.working || active
                        ? "font-medium text-sol-text"
                        : "text-sol-text-muted group-hover:text-sol-text"
                    }`}
                  >
                    {p.name}
                  </span>
                  {p.isYou && (
                    <span className="shrink-0 text-meta text-sol-text-dim">
                      you
                    </span>
                  )}
                </span>
                {p.subtitle && (
                  <span className="block truncate text-meta leading-4 text-sol-text-dim">
                    {p.subtitle}
                  </span>
                )}
              </span>
            </Link>
          );
        })}
        {hiddenCount > 0 && (
          <button
            type="button"
            onClick={() => setExpanded(true)}
            className="flex h-7 items-center gap-2 rounded-[6px] px-2.5 text-meta text-sol-text-dim transition-colors hover:bg-[var(--cs-hover)] hover:text-sol-text"
          >
            <ChevronDown className="h-3.5 w-3.5 shrink-0" />
            <span>{hiddenCount} more</span>
          </button>
        )}
        {expanded && people.length > VISIBLE_PEOPLE && (
          <button
            type="button"
            onClick={() => setExpanded(false)}
            className="flex h-7 items-center gap-2 rounded-[6px] px-2.5 text-meta text-sol-text-dim transition-colors hover:bg-[var(--cs-hover)] hover:text-sol-text"
          >
            <ChevronRight className="h-3.5 w-3.5 shrink-0" />
            <span>Show fewer</span>
          </button>
        )}
      </div>
    </div>
  );
});

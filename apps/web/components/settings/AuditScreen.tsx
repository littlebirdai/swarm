"use client";
import { Fragment, useState } from "react";
import { ChevronRight, Download, ShieldCheck } from "lucide-react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useQueryNoThrow } from "../../hooks/useQueryNoThrow";
import {
  AUDIT_WINDOWS,
  AUTHORITY_EVENT_KINDS,
  auditExport,
  auditExportFileName,
  auditPath,
  auditQueryArgs,
  detailChanges,
  kindLabel,
  kindTone,
  mergeAuditSearch,
  parseAuditFilters,
  type AuditFilters,
  type AuditRow,
  type AuthorityEventKind,
  type KindTone,
} from "../../lib/audit-view";
import { ShareControl } from "../ShareControl";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { modernChip } from "../ui/modernLook";
import { SettingsPanel, SettingsSection } from "./ui";

const TONE_CLASS: Record<KindTone, string> = {
  violet: "bg-sol-violet/10 text-sol-violet",
  yellow: "bg-sol-yellow/10 text-sol-yellow",
  blue: "bg-sol-blue/10 text-sol-blue",
  magenta: "bg-sol-magenta/10 text-sol-magenta",
  cyan: "bg-sol-cyan/10 text-sol-cyan",
  muted: "bg-sol-bg-alt text-sol-text-muted",
};

const when = (at: number) =>
  new Date(at).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });

const show = (value: unknown) =>
  value === undefined ? "—" : JSON.stringify(value);

function readFilters(): AuditFilters {
  return parseAuditFilters(
    typeof window === "undefined" ? "" : window.location.search,
  );
}

function writeFilters(filters: AuditFilters) {
  const { pathname, search, hash } = window.location;
  window.history.replaceState(
    window.history.state,
    "",
    `${pathname}${mergeAuditSearch(search, filters)}${hash}`,
  );
}

function download(text: string, name: string) {
  const url = URL.createObjectURL(
    new Blob([text], { type: "application/json" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

function KindBadge({ kind }: { kind: string }) {
  return (
    <span
      className={`inline-flex whitespace-nowrap rounded px-1.5 py-0.5 text-meta font-medium ${TONE_CLASS[kindTone(kind)]}`}
      data-audit-kind={kind}
    >
      {kindLabel(kind)}
    </span>
  );
}

function Where({ row }: { row: AuditRow }) {
  if (row.conversation_id)
    return (
      <a
        href={`/conversation/${row.conversation_id}`}
        onClick={(e) => e.stopPropagation()}
        className="font-mono text-xs text-sol-cyan hover:underline"
        data-audit-session={row.conversation_id}
      >
        session
      </a>
    );
  return (
    <span className="font-mono text-xs text-sol-text-dim">
      {row.workspace.split(":")[0]}
    </span>
  );
}

function DetailDiff({ row }: { row: AuditRow }) {
  const changes = detailChanges(row.detail);
  if (changes.length === 0)
    return <span className="text-sol-text-dim">No detail</span>;
  return (
    <table className="w-full font-mono text-meta" data-audit-diff>
      <tbody>
        {changes.map((c) => (
          <tr key={c.key} data-audit-change={c.key}>
            <td className="py-0.5 pr-3 text-sol-text-dim">{c.key}</td>
            <td className="py-0.5 pr-3 text-sol-red break-all">
              {show(c.before)}
            </td>
            <td className="py-0.5 text-sol-green break-all">{show(c.after)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function AuditScreen() {
  const [view, setView] = useState(() => {
    const filters = readFilters();
    return { filters, args: auditQueryArgs(filters, Date.now()) };
  });
  const { filters, args } = view;
  const [sessionDraft, setSessionDraft] = useState(filters.session);
  const [open, setOpen] = useState<string | null>(null);
  const { data, error } = useQueryNoThrow(api.authorityEvents.list, args);
  const rows = (data ?? []) as AuditRow[];

  const apply = (next: AuditFilters) => {
    setView({ filters: next, args: auditQueryArgs(next, Date.now()) });
    writeFilters(next);
  };

  return (
    <SettingsPanel>
      <SettingsSection
        title="Audit"
        icon={ShieldCheck}
        actions={
          <>
            <span
              className="tabular-nums text-xs text-sol-text-dim"
              data-audit-count
            >
              {data === undefined && !error ? "…" : rows.length}
            </span>
            <Button
              size="sm"
              variant="ghost"
              disabled={rows.length === 0}
              onClick={() => {
                const now = Date.now();
                download(
                  auditExport(rows, filters, now),
                  auditExportFileName(now),
                );
              }}
              data-audit-export
            >
              <Download className="h-3.5 w-3.5" />
              Export JSON
            </Button>
            <ShareControl label="audit view" path={auditPath(filters)} />
          </>
        }
        padded={false}
      >
        <div
          className="flex flex-wrap items-center gap-2 p-3"
          data-audit-filters
        >
          <select
            aria-label="Kind"
            className="h-7 rounded-control border border-sol-border bg-sol-card px-2 text-xs text-sol-text"
            value={filters.kind ?? ""}
            onChange={(e) =>
              apply({
                ...filters,
                kind: (e.target.value || null) as AuthorityEventKind | null,
              })
            }
            data-audit-kind-filter
          >
            <option value="">All kinds</option>
            {AUTHORITY_EVENT_KINDS.map((k) => (
              <option key={k} value={k}>
                {kindLabel(k)}
              </option>
            ))}
          </select>
          <div className="flex gap-1" role="radiogroup" aria-label="Window">
            {AUDIT_WINDOWS.map((w) => (
              <button
                key={w}
                type="button"
                role="radio"
                aria-checked={filters.window === w}
                className={modernChip({ active: filters.window === w })}
                onClick={() => apply({ ...filters, window: w })}
                data-audit-window={w}
              >
                {w === "all" ? "All" : w}
              </button>
            ))}
          </div>
          <form
            className="ml-auto"
            onSubmit={(e) => {
              e.preventDefault();
              apply({ ...filters, session: sessionDraft.trim() });
            }}
          >
            <Input
              aria-label="Session"
              placeholder="Session id"
              className="h-7 w-40 text-xs"
              value={sessionDraft}
              onChange={(e) => setSessionDraft(e.target.value)}
              data-audit-session-filter
            />
          </form>
        </div>
        {error ? (
          <div
            className="p-4 text-center text-xs text-sol-red"
            data-audit-error
          >
            {filters.session ? "Session not found" : "Audit unavailable"}
          </div>
        ) : data !== undefined && rows.length === 0 ? (
          <div
            className="p-6 text-center text-xs text-sol-text-dim"
            data-audit-empty
          >
            No events
          </div>
        ) : (
          <table className="w-full text-xs" data-audit-table>
            <thead>
              <tr className="border-b border-sol-border/40 text-left text-mark uppercase tracking-wide text-sol-text-dim">
                <th className="w-5" />
                <th className="py-1.5 pr-3 font-medium">When</th>
                <th className="py-1.5 pr-3 font-medium">Kind</th>
                <th className="py-1.5 pr-3 font-medium">Actor</th>
                <th className="py-1.5 pr-3 font-medium">Where</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const expanded = open === r._id;
                return (
                  <Fragment key={r._id}>
                    <tr
                      className="cursor-pointer border-b border-sol-border/20 align-middle hover:bg-sol-bg-alt/40"
                      onClick={() => setOpen(expanded ? null : r._id)}
                      onKeyDown={(e) => {
                        if (e.target !== e.currentTarget) return;
                        const { key, isComposing, keyCode } = e.nativeEvent;
                        if (isComposing || keyCode === 229) return;
                        if (key !== "Enter" && key !== " ") return;
                        e.preventDefault();
                        setOpen(expanded ? null : r._id);
                      }}
                      tabIndex={0}
                      aria-expanded={expanded}
                      data-audit-row={r._id}
                    >
                      <td className="pl-2 text-sol-text-dim">
                        <ChevronRight
                          className={`h-3 w-3 transition-transform ${expanded ? "rotate-90" : ""}`}
                        />
                      </td>
                      <td className="whitespace-nowrap py-1.5 pr-3 tabular-nums text-sol-text-muted">
                        {when(r.created_at)}
                      </td>
                      <td className="py-1.5 pr-3">
                        <KindBadge kind={r.kind} />
                      </td>
                      <td
                        className="max-w-[10rem] truncate py-1.5 pr-3 text-sol-text"
                        data-audit-actor
                      >
                        {r.actor_name ?? r.actor_user_id}
                      </td>
                      <td className="py-1.5 pr-3">
                        <Where row={r} />
                      </td>
                    </tr>
                    {expanded && (
                      <tr className="border-b border-sol-border/20 bg-sol-bg-alt/30">
                        <td />
                        <td colSpan={4} className="py-2 pr-3">
                          <DetailDiff row={r} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        )}
      </SettingsSection>
    </SettingsPanel>
  );
}

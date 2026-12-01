import {
  AUTHORITY_EVENT_KINDS,
  type AuthorityEventKind,
} from "@codecast/convex/convex/lib/authorityEvents";

export { AUTHORITY_EVENT_KINDS, type AuthorityEventKind };

export const AUDIT_PATH = "/settings/audit";
export const AUDIT_LIMIT = 500;

export const AUDIT_WINDOWS = ["24h", "7d", "30d", "all"] as const;
export type AuditWindow = (typeof AUDIT_WINDOWS)[number];

const WINDOW_MS: Record<AuditWindow, number | null> = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
  all: null,
};

export type AuditFilters = {
  kind: AuthorityEventKind | null;
  window: AuditWindow;
  session: string;
};

export const DEFAULT_AUDIT_FILTERS: AuditFilters = {
  kind: null,
  window: "7d",
  session: "",
};

export type AuditRow = {
  _id: string;
  kind: string;
  actor_user_id: string;
  actor_name?: string | null;
  conversation_id?: string;
  team_id?: string;
  target_user_id?: string;
  role_id?: string;
  share_table?: string;
  workspace: string;
  detail: { before?: unknown; after?: unknown };
  created_at: number;
};

const FILTER_KEYS = ["kind", "window", "session"] as const;

const isKind = (value: string | null): value is AuthorityEventKind =>
  value !== null &&
  (AUTHORITY_EVENT_KINDS as readonly string[]).includes(value);

const isWindow = (value: string | null): value is AuditWindow =>
  value !== null && (AUDIT_WINDOWS as readonly string[]).includes(value);

export function parseAuditFilters(search: string): AuditFilters {
  const params = new URLSearchParams(search);
  const kind = params.get("kind");
  const window = params.get("window");
  return {
    kind: isKind(kind) ? kind : null,
    window: isWindow(window) ? window : DEFAULT_AUDIT_FILTERS.window,
    session: (params.get("session") ?? "").trim().slice(0, 120),
  };
}

function filterEntries(filters: AuditFilters): [string, string][] {
  const out: [string, string][] = [];
  if (filters.kind) out.push(["kind", filters.kind]);
  if (filters.window !== DEFAULT_AUDIT_FILTERS.window)
    out.push(["window", filters.window]);
  const session = filters.session.trim();
  if (session) out.push(["session", session]);
  return out;
}

export function auditSearch(filters: AuditFilters): string {
  return new URLSearchParams(filterEntries(filters)).toString();
}

export function auditPath(filters: AuditFilters): string {
  const search = auditSearch(filters);
  return search ? `${AUDIT_PATH}?${search}` : AUDIT_PATH;
}

export function mergeAuditSearch(
  currentSearch: string,
  filters: AuditFilters,
): string {
  const params = new URLSearchParams(currentSearch);
  for (const key of FILTER_KEYS) params.delete(key);
  for (const [key, value] of filterEntries(filters)) params.set(key, value);
  const search = params.toString();
  return search ? `?${search}` : "";
}

export function auditQueryArgs(
  filters: AuditFilters,
  now: number,
): {
  kind?: AuthorityEventKind;
  session?: string;
  since?: number;
  limit: number;
} {
  const windowMs = WINDOW_MS[filters.window];
  const session = filters.session.trim();
  return {
    ...(filters.kind ? { kind: filters.kind } : {}),
    ...(session ? { session } : {}),
    ...(windowMs === null ? {} : { since: now - windowMs }),
    limit: AUDIT_LIMIT,
  };
}

const SECRET_KEY =
  /secret|token|password|passphrase|credential|private_?key|api_?key|_enc$|_hash$|^hash$/i;

export const REDACTED = "[redacted]";

export function redactDetail(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactDetail);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, inner]) => [
        key,
        SECRET_KEY.test(key) && typeof inner !== "boolean"
          ? REDACTED
          : redactDetail(inner),
      ]),
    );
  return value;
}

export type DetailChange = { key: string; before: unknown; after: unknown };

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : value === undefined
      ? {}
      : { value };

export function detailChanges(detail: AuditRow["detail"]): DetailChange[] {
  const before = asRecord(redactDetail(detail.before));
  const after = asRecord(redactDetail(detail.after));
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  return keys
    .filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]))
    .map((key) => ({ key, before: before[key], after: after[key] }));
}

export function kindLabel(kind: string): string {
  return kind.replaceAll("_", " ");
}

export type KindTone =
  | "violet"
  | "yellow"
  | "blue"
  | "magenta"
  | "cyan"
  | "muted";

export function kindTone(kind: string): KindTone {
  if (kind.startsWith("sso_")) return "violet";
  if (kind.startsWith("share_link") || kind.startsWith("team_read_key"))
    return "yellow";
  if (kind.startsWith("team_member")) return "blue";
  if (kind.startsWith("org_")) return "magenta";
  if (kind.startsWith("permission")) return "cyan";
  return "muted";
}

export function auditExport(
  rows: readonly AuditRow[],
  filters: AuditFilters,
  exportedAt: number,
): string {
  return JSON.stringify(
    {
      exported_at: new Date(exportedAt).toISOString(),
      filters: {
        kind: filters.kind,
        window: filters.window,
        session: filters.session.trim() || null,
      },
      count: rows.length,
      events: rows.map(redactDetail),
    },
    null,
    2,
  );
}

export function auditExportFileName(exportedAt: number): string {
  return `authority-audit-${new Date(exportedAt).toISOString().slice(0, 10)}.json`;
}

import { describe, expect, test } from "bun:test";
import {
  AUDIT_LIMIT,
  AUTHORITY_EVENT_KINDS,
  DEFAULT_AUDIT_FILTERS,
  REDACTED,
  auditExport,
  auditExportFileName,
  auditPath,
  auditQueryArgs,
  detailChanges,
  kindTone,
  mergeAuditSearch,
  parseAuditFilters,
  redactDetail,
  type AuditRow,
} from "./audit-view";

const NOW = Date.UTC(2026, 11, 1, 12);
const DAY = 24 * 60 * 60 * 1000;

describe("audit filters in the URL", () => {
  test("the SSO kinds are filterable", () => {
    expect(AUTHORITY_EVENT_KINDS).toContain("sso_config_changed");
    expect(AUTHORITY_EVENT_KINDS).toContain("sso_enforcement_changed");
    expect(AUTHORITY_EVENT_KINDS).toContain("sso_recovery_bypass_changed");
  });

  test("parses known values and falls back on unknown ones", () => {
    expect(
      parseAuditFilters(
        "?kind=sso_enforcement_changed&window=24h&session=jx7c6zk",
      ),
    ).toEqual({
      kind: "sso_enforcement_changed",
      window: "24h",
      session: "jx7c6zk",
    });
    expect(parseAuditFilters("?kind=drop_table&window=1y")).toEqual(
      DEFAULT_AUDIT_FILTERS,
    );
    expect(parseAuditFilters("")).toEqual(DEFAULT_AUDIT_FILTERS);
  });

  test("the path carries only the filters that differ from the default", () => {
    expect(auditPath(DEFAULT_AUDIT_FILTERS)).toBe("/settings/audit");
    const filters = {
      kind: "team_member_added" as const,
      window: "all" as const,
      session: " jx7 ",
    };
    expect(auditPath(filters)).toBe(
      "/settings/audit?kind=team_member_added&window=all&session=jx7",
    );
    expect(parseAuditFilters(auditPath(filters).split("?")[1])).toEqual({
      ...filters,
      session: "jx7",
    });
  });

  test("merging keeps the host page's own params", () => {
    expect(
      mergeAuditSearch("?tab=all&kind=share_link_minted", {
        ...DEFAULT_AUDIT_FILTERS,
        window: "30d",
      }),
    ).toBe("?tab=all&window=30d");
    expect(mergeAuditSearch("?window=24h", DEFAULT_AUDIT_FILTERS)).toBe("");
  });
});

describe("audit query args", () => {
  test("a window becomes a since bound; all has none", () => {
    expect(auditQueryArgs(DEFAULT_AUDIT_FILTERS, NOW)).toEqual({
      since: NOW - 7 * DAY,
      limit: AUDIT_LIMIT,
    });
    expect(
      auditQueryArgs(
        { kind: "sso_config_changed", window: "all", session: " s1 " },
        NOW,
      ),
    ).toEqual({
      kind: "sso_config_changed",
      session: "s1",
      limit: AUDIT_LIMIT,
    });
    expect(
      auditQueryArgs({ ...DEFAULT_AUDIT_FILTERS, window: "24h" }, NOW).since,
    ).toBe(NOW - DAY);
  });
});

describe("audit detail", () => {
  test("redacts secret-shaped keys at any depth and keeps flags", () => {
    expect(
      redactDetail({
        client_secret_enc: "v1.abc",
        nested: [{ token: "t", name: "ok" }],
        has_client_secret: true,
        share_token_hash: "h",
        privateKey: "pk",
        apiKey: "ak",
        api_key: "ak2",
        keyboard: "qwerty",
      }),
    ).toEqual({
      client_secret_enc: REDACTED,
      nested: [{ token: REDACTED, name: "ok" }],
      has_client_secret: true,
      share_token_hash: REDACTED,
      privateKey: REDACTED,
      apiKey: REDACTED,
      api_key: REDACTED,
      keyboard: "qwerty",
    });
  });

  test("lists only the keys that changed", () => {
    expect(
      detailChanges({
        before: { phase: "verified", domains: ["acme.dev"] },
        after: { phase: "enforced", domains: ["acme.dev"], bypass_until: 5 },
      }),
    ).toEqual([
      { key: "phase", before: "verified", after: "enforced" },
      { key: "bypass_until", before: undefined, after: 5 },
    ]);
    expect(detailChanges({ before: "member", after: "admin" })).toEqual([
      { key: "value", before: "member", after: "admin" },
    ]);
    expect(detailChanges({})).toEqual([]);
  });

  test("tones group kinds by family", () => {
    expect(kindTone("sso_enforcement_changed")).toBe("violet");
    expect(kindTone("team_member_removed")).toBe("blue");
    expect(kindTone("staff_daemon_command")).toBe("muted");
  });
});

describe("audit export", () => {
  test("writes the filters, count and redacted rows", () => {
    const row: AuditRow & { share_token_hash: string } = {
      _id: "ev1",
      kind: "share_link_minted",
      actor_user_id: "u1",
      actor_name: "Ada",
      workspace: "team:t1",
      share_token_hash: "abc",
      detail: { after: { token: "raw" } },
      created_at: NOW,
    };
    const out = JSON.parse(
      auditExport(
        [row],
        { ...DEFAULT_AUDIT_FILTERS, kind: row.kind as any },
        NOW,
      ),
    );
    expect(out).toEqual({
      exported_at: "2026-12-01T12:00:00.000Z",
      filters: { kind: "share_link_minted", window: "7d", session: null },
      count: 1,
      events: [
        {
          ...row,
          share_token_hash: REDACTED,
          detail: { after: { token: REDACTED } },
        },
      ],
    });
    expect(auditExportFileName(NOW)).toBe("authority-audit-2026-12-01.json");
  });
});

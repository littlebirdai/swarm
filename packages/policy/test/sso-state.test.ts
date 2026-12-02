import { describe, expect, it } from "bun:test";
import {
  RECOVERY_BYPASS_DEFAULT_MS,
  RECOVERY_BYPASS_MAX_MS,
  SSO_EVENT_TYPES,
  SSO_PHASES,
  clampRecoveryBypassMs,
  effectiveSsoPhase,
  evaluateSsoAdmission,
  initialTeamSsoState,
  issuerUrlRefusal,
  normalizeSsoDomains,
  transitionTeamSso,
  type SsoAuthMethod,
  type SsoEvent,
  type SsoEventType,
  type SsoPhase,
  type SsoRefusal,
  type TeamSsoState,
} from "@codecast/policy/sso-state";

const NOW = 1_000_000;
const ISSUER = "https://idp.example.com/";
const ADMIN = "user_admin";
const MEMBER = "user_member";

function stateIn(phase: SsoPhase, patch: Partial<TeamSsoState> = {}) {
  const base: TeamSsoState =
    phase === "unconfigured"
      ? initialTeamSsoState(0)
      : {
          phase,
          protocol: "oidc",
          issuerUrl: ISSUER,
          domains: ["example.com"],
          recoveryAdminIds: [ADMIN],
          verifiedAt: phase === "draft" ? null : 10,
          bypassUntil: phase === "recovery_bypass" ? NOW + 60_000 : null,
          updatedAt: 10,
        };
  return { ...base, ...patch };
}

function eventOf(type: SsoEventType, now = NOW): SsoEvent {
  switch (type) {
    case "save_draft":
      return {
        type,
        now,
        protocol: "saml",
        issuerUrl: "https://login.example.org/saml",
        domains: [" Example.ORG ", "example.org", "corp.example.org."],
        recoveryAdminIds: [ADMIN, ADMIN, " "],
      };
    case "start_recovery_bypass":
      return { type, now, actorIsRecoveryAdmin: true };
    default:
      return { type, now };
  }
}

type Cell = SsoPhase | SsoRefusal;

const TABLE: Record<SsoPhase, Record<SsoEventType, Cell>> = {
  unconfigured: {
    save_draft: "draft",
    verify_succeeded: "invalid_transition",
    verify_failed: "invalid_transition",
    enable_optional: "verification_required",
    enforce: "verification_required",
    start_recovery_bypass: "invalid_transition",
    end_recovery_bypass: "invalid_transition",
    bypass_expired: "invalid_transition",
    disable: "unconfigured",
  },
  draft: {
    save_draft: "draft",
    verify_succeeded: "verified",
    verify_failed: "draft",
    enable_optional: "verification_required",
    enforce: "verification_required",
    start_recovery_bypass: "invalid_transition",
    end_recovery_bypass: "invalid_transition",
    bypass_expired: "invalid_transition",
    disable: "unconfigured",
  },
  verified: {
    save_draft: "draft",
    verify_succeeded: "verified",
    verify_failed: "draft",
    enable_optional: "optional",
    enforce: "enforced",
    start_recovery_bypass: "invalid_transition",
    end_recovery_bypass: "invalid_transition",
    bypass_expired: "invalid_transition",
    disable: "unconfigured",
  },
  optional: {
    save_draft: "draft",
    verify_succeeded: "optional",
    verify_failed: "draft",
    enable_optional: "optional",
    enforce: "enforced",
    start_recovery_bypass: "invalid_transition",
    end_recovery_bypass: "invalid_transition",
    bypass_expired: "invalid_transition",
    disable: "unconfigured",
  },
  enforced: {
    save_draft: "enforced_config_locked",
    verify_succeeded: "enforced",
    verify_failed: "enforced",
    enable_optional: "optional",
    enforce: "enforced",
    start_recovery_bypass: "recovery_bypass",
    end_recovery_bypass: "invalid_transition",
    bypass_expired: "invalid_transition",
    disable: "unconfigured",
  },
  recovery_bypass: {
    save_draft: "draft",
    verify_succeeded: "recovery_bypass",
    verify_failed: "recovery_bypass",
    enable_optional: "optional",
    enforce: "enforced",
    start_recovery_bypass: "bypass_already_active",
    end_recovery_bypass: "enforced",
    bypass_expired: "bypass_not_expired",
    disable: "unconfigured",
  },
};

const outcome = (state: TeamSsoState, event: SsoEvent): Cell => {
  const r = transitionTeamSso(state, event);
  return r.ok ? r.state.phase : r.refusal;
};

describe("transitionTeamSso state table", () => {
  const cells = SSO_PHASES.flatMap((phase) =>
    SSO_EVENT_TYPES.map((type) => [phase, type] as const),
  );

  it("covers every phase and event: 6 x 9 = 54 cells", () => {
    expect(cells.length).toBe(54);
    expect(Object.keys(TABLE).sort()).toEqual([...SSO_PHASES].sort());
    for (const phase of SSO_PHASES)
      expect(Object.keys(TABLE[phase]).sort()).toEqual(
        [...SSO_EVENT_TYPES].sort(),
      );
  });

  for (const [phase, type] of cells) {
    it(`${phase} + ${type} -> ${TABLE[phase][type]}`, () => {
      expect(outcome(stateIn(phase), eventOf(type))).toBe(TABLE[phase][type]);
    });
  }

  it("a refusal leaves no new state and names a reason", () => {
    const r = transitionTeamSso(stateIn("draft"), eventOf("enforce"));
    expect(r).toEqual({
      ok: false,
      refusal: "verification_required",
      detail: "verify the configuration first",
    });
  });
});

describe("transitionTeamSso safe defaults", () => {
  it("starts unconfigured with nothing enforced", () => {
    expect(initialTeamSsoState(5)).toEqual({
      phase: "unconfigured",
      protocol: null,
      issuerUrl: null,
      domains: [],
      recoveryAdminIds: [],
      verifiedAt: null,
      bypassUntil: null,
      updatedAt: 5,
    });
  });

  it("save_draft normalizes domains and recovery admins and clears verification", () => {
    const r = transitionTeamSso(stateIn("optional"), eventOf("save_draft"));
    expect(r.ok && r.state).toEqual({
      phase: "draft",
      protocol: "saml",
      issuerUrl: "https://login.example.org/saml",
      domains: ["example.org", "corp.example.org"],
      recoveryAdminIds: [ADMIN],
      verifiedAt: null,
      bypassUntil: null,
      updatedAt: NOW,
    });
  });

  it("verify_succeeded stamps verifiedAt; verify_failed from verified drops it", () => {
    const verified = transitionTeamSso(
      stateIn("draft"),
      eventOf("verify_succeeded"),
    );
    expect(verified.ok && verified.state.verifiedAt).toBe(NOW);
    const failed = transitionTeamSso(
      stateIn("verified"),
      eventOf("verify_failed"),
    );
    expect(failed.ok && failed.state).toMatchObject({
      phase: "draft",
      verifiedAt: null,
    });
  });

  it("enforce needs a recovery admin and a domain", () => {
    for (const phase of ["verified", "optional", "recovery_bypass"] as const) {
      expect(
        outcome(stateIn(phase, { recoveryAdminIds: [] }), eventOf("enforce")),
      ).toBe("recovery_admin_required");
      expect(outcome(stateIn(phase, { domains: [] }), eventOf("enforce"))).toBe(
        "domain_required",
      );
    }
  });

  it("a recovery bypass needs a recovery admin and is bounded", () => {
    expect(
      outcome(stateIn("enforced"), {
        type: "start_recovery_bypass",
        now: NOW,
        actorIsRecoveryAdmin: false,
      }),
    ).toBe("not_recovery_admin");
    const open = (durationMs?: number) => {
      const r = transitionTeamSso(stateIn("enforced"), {
        type: "start_recovery_bypass",
        now: NOW,
        actorIsRecoveryAdmin: true,
        durationMs,
      });
      return r.ok ? r.state.bypassUntil : null;
    };
    expect(open()).toBe(NOW + RECOVERY_BYPASS_DEFAULT_MS);
    expect(open(7 * RECOVERY_BYPASS_MAX_MS)).toBe(NOW + RECOVERY_BYPASS_MAX_MS);
    expect(open(Number.POSITIVE_INFINITY)).toBe(
      NOW + RECOVERY_BYPASS_DEFAULT_MS,
    );
    expect(open(-5)).toBe(NOW + 60_000);
    expect(clampRecoveryBypassMs(2 * 60 * 60 * 1000)).toBe(2 * 60 * 60 * 1000);
  });

  it("an expired bypass returns to enforced and never stays open", () => {
    const expired = stateIn("recovery_bypass", { bypassUntil: NOW - 1 });
    expect(effectiveSsoPhase(expired, NOW)).toBe("enforced");
    expect(outcome(expired, eventOf("bypass_expired"))).toBe("enforced");
    expect(outcome(expired, eventOf("verify_succeeded"))).toBe("enforced");
    expect(outcome(expired, eventOf("start_recovery_bypass"))).toBe(
      "recovery_bypass",
    );
    expect(outcome(expired, eventOf("save_draft"))).toBe(
      "enforced_config_locked",
    );
    expect(
      outcome(stateIn("recovery_bypass", { bypassUntil: NOW }), {
        type: "bypass_expired",
        now: NOW,
      }),
    ).toBe("enforced");
    expect(
      outcome(stateIn("recovery_bypass", { bypassUntil: null }), {
        type: "verify_failed",
        now: NOW,
      }),
    ).toBe("enforced");
  });

  it("disable returns every phase to the unconfigured default", () => {
    for (const phase of SSO_PHASES) {
      const r = transitionTeamSso(stateIn(phase), eventOf("disable"));
      expect(r.ok && r.state).toEqual(initialTeamSsoState(NOW));
    }
  });
});

describe("issuer URL and domain validation", () => {
  it("accepts a public https issuer", () => {
    expect(issuerUrlRefusal(ISSUER)).toBeNull();
    expect(issuerUrlRefusal("https://acme.okta.com/oauth2/default")).toBeNull();
  });

  it.each([
    ["http://idp.example.com", "issuer URL must use https"],
    [
      "https://user:pw@idp.example.com",
      "issuer URL must not carry credentials",
    ],
    ["https://admin@idp.example.com", "issuer URL must not carry credentials"],
    ["https://127.0.0.1/", "127.0.0.1 is a private address"],
    ["https://169.254.169.254/latest", "169.254.169.254 is a private address"],
    ["https://10.0.0.8/", "10.0.0.8 is a private address"],
    ["https://[::1]/", "::1 is a private address"],
    ["https://localhost/", "localhost is a local host"],
    ["https://idp.internal/", "idp.internal is a local host"],
    ["https://keycloak/", "keycloak is not a public host name"],
    ["not a url", "issuer URL is not a URL"],
    ["javascript:alert(1)", "issuer URL must use https"],
    [
      "https://93.184.216.34/",
      "issuer URL must name a host, not an IP address",
    ],
    [
      "https://[2606:4700:4700::1111]/",
      "issuer URL must name a host, not an IP address",
    ],
    ["https://localhost../", "issuer URL host must not end in or repeat dots"],
    [
      "https://idp.internal../",
      "issuer URL host must not end in or repeat dots",
    ],
    [
      "https://idp.example.com./",
      "issuer URL host must not end in or repeat dots",
    ],
    [
      "https://idp..example.com/",
      "issuer URL host must not end in or repeat dots",
    ],
    [
      "https://idp.example.com/?foo=bar",
      "issuer URL must not carry a query or fragment",
    ],
    [
      "https://idp.example.com/#baz",
      "issuer URL must not carry a query or fragment",
    ],
    [
      "https://idp.example.com/?",
      "issuer URL must not carry a query or fragment",
    ],
    [
      "https://idp.example.com/\r\nX-Injected: 1",
      "issuer URL must not contain control characters",
    ],
    [
      "https://idp.example.com/\u0000",
      "issuer URL must not contain control characters",
    ],
    [
      "https://idp.example.com/\u007f",
      "issuer URL must not contain control characters",
    ],
  ])("refuses %s", (url, reason) => {
    expect(issuerUrlRefusal(url)).toBe(reason);
    const r = transitionTeamSso(initialTeamSsoState(), {
      ...(eventOf("save_draft") as Extract<SsoEvent, { type: "save_draft" }>),
      issuerUrl: url,
    });
    expect(r).toEqual({ ok: false, refusal: "invalid_config", detail: reason });
  });

  it("lowercases, trims and dedupes domains", () => {
    expect(
      normalizeSsoDomains([" ACME.com", "acme.com.", "eu.acme.com"]),
    ).toEqual({ ok: true, domains: ["acme.com", "eu.acme.com"] });
  });

  it.each([
    "*.acme.com",
    "",
    "  ",
    "10.0.0.1",
    "::1",
    "acme",
    "-acme.com",
    "acme-.com",
    "ac me.com",
    "acme.com/path",
    "user@acme.com",
    "acme.c",
  ])("refuses domain %p", (domain) => {
    expect(normalizeSsoDomains([domain]).ok).toBe(false);
    const r = transitionTeamSso(initialTeamSsoState(), {
      ...(eventOf("save_draft") as Extract<SsoEvent, { type: "save_draft" }>),
      domains: [domain],
    });
    expect(r.ok ? null : r.refusal).toBe("invalid_config");
  });

  it.each([
    "gmail.com",
    "GMAIL.COM",
    "outlook.com",
    "yahoo.com",
    "icloud.com.",
  ])("refuses the consumer domain %p", (domain) => {
    const r = transitionTeamSso(initialTeamSsoState(), {
      ...(eventOf("save_draft") as Extract<SsoEvent, { type: "save_draft" }>),
      domains: ["example.org", domain],
    });
    expect(r.ok ? null : r.refusal).toBe("consumer_domain_disallowed");
  });

  it("refuses an unknown protocol", () => {
    const r = transitionTeamSso(initialTeamSsoState(), {
      ...(eventOf("save_draft") as Extract<SsoEvent, { type: "save_draft" }>),
      protocol: "ldap" as "oidc",
    });
    expect(r.ok ? null : r.refusal).toBe("invalid_config");
  });
});

describe("evaluateSsoAdmission", () => {
  const admit = (
    state: TeamSsoState,
    email: string,
    authMethod: SsoAuthMethod,
    userId: string | null = MEMBER,
    now = NOW,
  ) => evaluateSsoAdmission({ state, email, userId, authMethod, now }).decision;

  it("lets everyone in while SSO is not enforced", () => {
    for (const phase of [
      "unconfigured",
      "draft",
      "verified",
      "optional",
    ] as const) {
      const r = evaluateSsoAdmission({
        state: stateIn(phase),
        email: "dev@example.com",
        userId: MEMBER,
        authMethod: "password",
        now: NOW,
      });
      expect(r).toEqual({
        decision: "allow",
        effectivePhase: phase,
        reason: "sso_not_enforced",
      });
    }
  });

  it("requires SSO for every non-SSO method on an enforced domain", () => {
    const enforced = stateIn("enforced");
    for (const method of [
      "password",
      "oauth",
      "email_code",
      "passkey",
    ] as const)
      expect(admit(enforced, "dev@Example.com", method)).toBe("require_sso");
    expect(admit(enforced, "dev@example.com", "sso")).toBe("allow");
    expect(admit(enforced, "dev@example.com", "password", ADMIN)).toBe(
      "require_sso",
    );
  });

  it("leaves other domains and malformed emails alone", () => {
    const enforced = stateIn("enforced");
    expect(admit(enforced, "guest@partner.io", "password")).toBe("allow");
    expect(admit(enforced, "dev@sub.example.com", "password")).toBe("allow");
    expect(admit(enforced, "no-at-sign", "password")).toBe("allow");
  });

  it("an open bypass admits only recovery admins", () => {
    const open = stateIn("recovery_bypass");
    expect(
      evaluateSsoAdmission({
        state: open,
        email: "root@example.com",
        userId: ADMIN,
        authMethod: "password",
        now: NOW,
      }),
    ).toEqual({
      decision: "allow_recovery_bypass",
      effectivePhase: "recovery_bypass",
      reason: "recovery_admin_bypass",
    });
    expect(
      evaluateSsoAdmission({
        state: open,
        email: "dev@example.com",
        userId: MEMBER,
        authMethod: "password",
        now: NOW,
      }),
    ).toEqual({
      decision: "require_sso",
      effectivePhase: "enforced",
      reason: "sso_required",
    });
    for (const [email, method, user] of [
      ["dev@example.com", "sso", MEMBER],
      ["guest@partner.io", "password", MEMBER],
      ["dev@example.com", "password", null],
    ] as const)
      expect(
        evaluateSsoAdmission({
          state: open,
          email,
          userId: user,
          authMethod: method,
          now: NOW,
        }).effectivePhase,
      ).toBe("enforced");
    expect(admit(open, "dev@example.com", "password", null)).toBe(
      "require_sso",
    );
    expect(admit(open, "dev@example.com", "sso", MEMBER)).toBe("allow");
    expect(admit(open, "guest@partner.io", "password", MEMBER)).toBe("allow");
  });

  it("an expired bypass is enforced again, recovery admins included", () => {
    const expired = stateIn("recovery_bypass", { bypassUntil: NOW });
    const r = evaluateSsoAdmission({
      state: expired,
      email: "root@example.com",
      userId: ADMIN,
      authMethod: "password",
      now: NOW,
    });
    expect(r).toEqual({
      decision: "require_sso",
      effectivePhase: "enforced",
      reason: "sso_required",
    });
  });
});

import {
  internalHostRefusal,
  isIpLiteral,
} from "@codecast/network/internalHost";
import { isFreeMailDomain } from "./free-mail";

export const SSO_PHASES = [
  "unconfigured",
  "draft",
  "verified",
  "optional",
  "enforced",
  "recovery_bypass",
] as const;
export type SsoPhase = (typeof SSO_PHASES)[number];

export const SSO_PROTOCOLS = ["oidc", "saml"] as const;
export type SsoProtocol = (typeof SSO_PROTOCOLS)[number];

export const SSO_EVENT_TYPES = [
  "save_draft",
  "verify_succeeded",
  "verify_failed",
  "enable_optional",
  "enforce",
  "start_recovery_bypass",
  "end_recovery_bypass",
  "bypass_expired",
  "disable",
] as const;
export type SsoEventType = (typeof SSO_EVENT_TYPES)[number];

export const SSO_AUTH_METHODS = [
  "sso",
  "password",
  "oauth",
  "email_code",
  "passkey",
] as const;
export type SsoAuthMethod = (typeof SSO_AUTH_METHODS)[number];

export const RECOVERY_BYPASS_DEFAULT_MS = 60 * 60 * 1000;
export const RECOVERY_BYPASS_MAX_MS = 24 * 60 * 60 * 1000;
export const RECOVERY_BYPASS_MIN_MS = 60 * 1000;

export type TeamSsoState = {
  phase: SsoPhase;
  protocol: SsoProtocol | null;
  issuerUrl: string | null;
  domains: string[];
  recoveryAdminIds: string[];
  verifiedAt: number | null;
  bypassUntil: number | null;
  updatedAt: number;
};

export type SsoDraftInput = {
  protocol: SsoProtocol;
  issuerUrl: string;
  domains: readonly string[];
  recoveryAdminIds: readonly string[];
};

export type SsoEvent =
  | ({ type: "save_draft"; now: number } & SsoDraftInput)
  | { type: "verify_succeeded"; now: number }
  | { type: "verify_failed"; now: number }
  | { type: "enable_optional"; now: number }
  | { type: "enforce"; now: number }
  | {
      type: "start_recovery_bypass";
      now: number;
      actorIsRecoveryAdmin: boolean;
      durationMs?: number;
    }
  | { type: "end_recovery_bypass"; now: number }
  | { type: "bypass_expired"; now: number }
  | { type: "disable"; now: number };

export type SsoRefusal =
  | "invalid_config"
  | "verification_required"
  | "recovery_admin_required"
  | "domain_required"
  | "consumer_domain_disallowed"
  | "enforced_config_locked"
  | "not_recovery_admin"
  | "bypass_already_active"
  | "bypass_not_expired"
  | "invalid_transition";

export type SsoTransition =
  | { ok: true; state: TeamSsoState }
  | { ok: false; refusal: SsoRefusal; detail: string };

export function initialTeamSsoState(now = 0): TeamSsoState {
  return {
    phase: "unconfigured",
    protocol: null,
    issuerUrl: null,
    domains: [],
    recoveryAdminIds: [],
    verifiedAt: null,
    bypassUntil: null,
    updatedAt: now,
  };
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export function issuerUrlRefusal(raw: string): string | null {
  if (CONTROL_CHARS.test(raw))
    return "issuer URL must not contain control characters";
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return "issuer URL is not a URL";
  }
  if (url.protocol !== "https:") return "issuer URL must use https";
  if (url.username || url.password)
    return "issuer URL must not carry credentials";
  if (url.search || url.hash || /[?#]/.test(raw.trim()))
    return "issuer URL must not carry a query or fragment";
  if (/\.\.|\.$/.test(url.hostname))
    return "issuer URL host must not end in or repeat dots";
  const internal = internalHostRefusal(url.toString());
  if (internal) return internal;
  if (isIpLiteral(url.hostname.replace(/^\[|\]$/g, "")))
    return "issuer URL must name a host, not an IP address";
  return null;
}

const HOSTNAME_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

export function normalizeSsoDomain(raw: string): string | null {
  const domain = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!domain || domain.includes("*") || isIpLiteral(domain)) return null;
  return HOSTNAME_RE.test(domain) ? domain : null;
}

export function normalizeSsoDomains(
  raw: readonly string[],
): { ok: true; domains: string[] } | { ok: false; detail: string } {
  const out: string[] = [];
  for (const entry of raw) {
    const domain = normalizeSsoDomain(entry);
    if (!domain) return { ok: false, detail: `"${entry}" is not a domain` };
    if (!out.includes(domain)) out.push(domain);
  }
  return { ok: true, domains: out };
}

export function clampRecoveryBypassMs(durationMs: number | undefined): number {
  if (durationMs === undefined || !Number.isFinite(durationMs))
    return RECOVERY_BYPASS_DEFAULT_MS;
  return Math.min(
    Math.max(Math.floor(durationMs), RECOVERY_BYPASS_MIN_MS),
    RECOVERY_BYPASS_MAX_MS,
  );
}

const ok = (state: TeamSsoState): SsoTransition => ({ ok: true, state });
const refuse = (refusal: SsoRefusal, detail: string): SsoTransition => ({
  ok: false,
  refusal,
  detail,
});

function invalid(phase: SsoPhase, type: SsoEventType): SsoTransition {
  return refuse("invalid_transition", `${type} is not allowed while ${phase}`);
}

function draftFrom(
  event: Extract<SsoEvent, { type: "save_draft" }>,
): SsoTransition {
  if (!SSO_PROTOCOLS.includes(event.protocol))
    return refuse("invalid_config", `${event.protocol} is not oidc or saml`);
  const urlRefusal = issuerUrlRefusal(event.issuerUrl);
  if (urlRefusal) return refuse("invalid_config", urlRefusal);
  const domains = normalizeSsoDomains(event.domains);
  if (!domains.ok) return refuse("invalid_config", domains.detail);
  const consumer = domains.domains.find(isFreeMailDomain);
  if (consumer)
    return refuse(
      "consumer_domain_disallowed",
      `${consumer} is a consumer mail domain`,
    );
  const recoveryAdminIds = [
    ...new Set(event.recoveryAdminIds.map((id) => id.trim()).filter(Boolean)),
  ];
  return ok({
    phase: "draft",
    protocol: event.protocol,
    issuerUrl: new URL(event.issuerUrl.trim()).toString(),
    domains: domains.domains,
    recoveryAdminIds,
    verifiedAt: null,
    bypassUntil: null,
    updatedAt: event.now,
  });
}

function enforceFrom(state: TeamSsoState, now: number): SsoTransition {
  if (state.recoveryAdminIds.length < 1)
    return refuse(
      "recovery_admin_required",
      "name at least one recovery admin before enforcing",
    );
  if (state.domains.length < 1)
    return refuse("domain_required", "name at least one domain to enforce");
  return ok({ ...state, phase: "enforced", bypassUntil: null, updatedAt: now });
}

function bypassExpired(state: TeamSsoState, now: number): boolean {
  return state.bypassUntil === null || now >= state.bypassUntil;
}

export function transitionTeamSso(
  state: TeamSsoState,
  event: SsoEvent,
): SsoTransition {
  const { now } = event;
  const at = (patch: Partial<TeamSsoState>): SsoTransition =>
    ok({ ...state, ...patch, updatedAt: now });
  if (event.type === "disable") return ok(initialTeamSsoState(now));

  switch (state.phase) {
    case "unconfigured":
      switch (event.type) {
        case "save_draft":
          return draftFrom(event);
        case "enable_optional":
        case "enforce":
          return refuse(
            "verification_required",
            "save and verify a configuration first",
          );
        default:
          return invalid(state.phase, event.type);
      }
    case "draft":
      switch (event.type) {
        case "save_draft":
          return draftFrom(event);
        case "verify_succeeded":
          return at({ phase: "verified", verifiedAt: now });
        case "verify_failed":
          return at({ verifiedAt: null });
        case "enable_optional":
        case "enforce":
          return refuse(
            "verification_required",
            "verify the configuration first",
          );
        default:
          return invalid(state.phase, event.type);
      }
    case "verified":
    case "optional":
      switch (event.type) {
        case "save_draft":
          return draftFrom(event);
        case "verify_succeeded":
          return at({ verifiedAt: now });
        case "verify_failed":
          return at({ phase: "draft", verifiedAt: null });
        case "enable_optional":
          return at({ phase: "optional" });
        case "enforce":
          return enforceFrom(state, now);
        default:
          return invalid(state.phase, event.type);
      }
    case "enforced":
      switch (event.type) {
        case "save_draft":
          return refuse(
            "enforced_config_locked",
            "switch to optional or start a recovery bypass before editing",
          );
        case "verify_succeeded":
          return at({ verifiedAt: now });
        case "verify_failed":
          return at({});
        case "enable_optional":
          return at({ phase: "optional" });
        case "enforce":
          return enforceFrom(state, now);
        case "start_recovery_bypass":
          if (!event.actorIsRecoveryAdmin)
            return refuse(
              "not_recovery_admin",
              "only a recovery admin can start a bypass",
            );
          return at({
            phase: "recovery_bypass",
            bypassUntil: now + clampRecoveryBypassMs(event.durationMs),
          });
        default:
          return invalid(state.phase, event.type);
      }
    case "recovery_bypass":
      if (
        bypassExpired(state, now) &&
        event.type !== "bypass_expired" &&
        event.type !== "end_recovery_bypass"
      )
        return transitionTeamSso(
          { ...state, phase: "enforced", bypassUntil: null },
          event,
        );
      switch (event.type) {
        case "save_draft":
          return draftFrom(event);
        case "verify_succeeded":
          return at({ verifiedAt: now });
        case "verify_failed":
          return at({});
        case "enable_optional":
          return at({ phase: "optional", bypassUntil: null });
        case "enforce":
          return enforceFrom(state, now);
        case "start_recovery_bypass":
          return refuse(
            "bypass_already_active",
            "a recovery bypass is already open",
          );
        case "end_recovery_bypass":
          return at({ phase: "enforced", bypassUntil: null });
        case "bypass_expired":
          if (!bypassExpired(state, now))
            return refuse(
              "bypass_not_expired",
              "the recovery bypass is still open",
            );
          return at({ phase: "enforced", bypassUntil: null });
      }
  }
}

export function effectiveSsoPhase(state: TeamSsoState, now: number): SsoPhase {
  return state.phase === "recovery_bypass" && bypassExpired(state, now)
    ? "enforced"
    : state.phase;
}

export function emailDomain(email: string): string | null {
  const at = email.lastIndexOf("@");
  if (at < 1) return null;
  return normalizeSsoDomain(email.slice(at + 1));
}

export type SsoAdmissionDecision =
  | "allow"
  | "require_sso"
  | "allow_recovery_bypass";

export type SsoAdmission = {
  decision: SsoAdmissionDecision;
  effectivePhase: SsoPhase;
  reason:
    | "sso_not_enforced"
    | "domain_not_enforced"
    | "signed_in_with_sso"
    | "recovery_admin_bypass"
    | "sso_required";
};

export function ssoGovernsEmail(state: TeamSsoState, email: string): boolean {
  const domain = emailDomain(email);
  return domain !== null && state.domains.includes(domain);
}

export function evaluateSsoAdmission(input: {
  state: TeamSsoState;
  email: string;
  userId: string | null;
  authMethod: SsoAuthMethod;
  now: number;
}): SsoAdmission {
  const { state } = input;
  const phase = effectiveSsoPhase(state, input.now);
  const result = (
    decision: SsoAdmissionDecision,
    reason: SsoAdmission["reason"],
  ): SsoAdmission => ({
    decision,
    effectivePhase:
      phase === "recovery_bypass" && decision !== "allow_recovery_bypass"
        ? "enforced"
        : phase,
    reason,
  });
  const effectivePhase = phase;
  if (effectivePhase !== "enforced" && effectivePhase !== "recovery_bypass")
    return result("allow", "sso_not_enforced");
  if (!ssoGovernsEmail(state, input.email))
    return result("allow", "domain_not_enforced");
  if (input.authMethod === "sso") return result("allow", "signed_in_with_sso");
  if (
    effectivePhase === "recovery_bypass" &&
    input.userId !== null &&
    state.recoveryAdminIds.includes(input.userId)
  )
    return result("allow_recovery_bypass", "recovery_admin_bypass");
  return result("require_sso", "sso_required");
}

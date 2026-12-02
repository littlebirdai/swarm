export const SSO_SESSION_KEY = "codecast.sso-sign-in";

export type PendingSsoSignIn = { binding: string; returnTo: string };

const MESSAGES: Record<string, string> = {
  sso_not_configured: "No team has single sign-on for this email domain.",
  invalid_email: "Enter your work email.",
  invalid_request: "Single sign-on could not start. Try again.",
  idp_unreachable: "Your identity provider did not answer. Try again.",
  idp_error: "Your identity provider did not complete the sign-in.",
  expired: "The sign-in took too long. Start again.",
  email_unverified: "Your identity provider did not verify your email.",
  domain_mismatch:
    "Your identity provider signed in an email from another domain.",
  sso_not_active: "Single sign-on is not active for your team.",
  assertion_replayed: "This sign-in was already used. Start again.",
  sso_grant_invalid: "This single sign-on link is not valid. Start again.",
  sso_required:
    "Your team requires single sign-on for this email. Use Sign in with SSO.",
};

export function ssoErrorMessage(code: string): string {
  return MESSAGES[code] ?? "Single sign-on failed. Start again.";
}

export function ssoSiteUrl(convexUrl: string): string {
  return convexUrl.replace(/\/+$/, "").replace(".convex.cloud", ".convex.site");
}

export function ssoStartUrl(
  convexUrl: string,
  email: string,
  binding: string,
): string {
  const query = new URLSearchParams({ email: email.trim(), binding });
  return `${ssoSiteUrl(convexUrl)}/auth/sso/start?${query.toString()}`;
}

export function newSsoBinding(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function rememberSsoSignIn(
  storage: Storage,
  pending: PendingSsoSignIn,
): void {
  storage.setItem(SSO_SESSION_KEY, JSON.stringify(pending));
}

export function takeSsoSignIn(storage: Storage): PendingSsoSignIn | null {
  const raw = storage.getItem(SSO_SESSION_KEY);
  storage.removeItem(SSO_SESSION_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed?.binding === "string" &&
      typeof parsed?.returnTo === "string"
      ? parsed
      : null;
  } catch {
    return null;
  }
}

export function ssoErrorCode(err: unknown): string | null {
  const data = (err as { data?: { code?: unknown } } | null)?.data;
  if (typeof data?.code === "string") return data.code;
  const message = err instanceof Error ? err.message : "";
  const match = message.match(/"code":"([a-z_]+)"/);
  if (match) return match[1]!;
  return message.includes("single sign-on") ? "sso_required" : null;
}

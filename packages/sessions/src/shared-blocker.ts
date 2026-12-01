export type SharedBlockerKind = "auth_expired" | "main_broken" | "rate_limited";

export interface SharedBlockerCause {
  kind: SharedBlockerKind;
  label: string;
}

const CAUSES: ReadonlyArray<{
  kind: SharedBlockerKind;
  label: string;
  codes: readonly string[];
  patterns: readonly RegExp[];
}> = [
  {
    kind: "auth_expired",
    label: "Provider sign-in expired",
    codes: ["AUTH_EXPIRED", "UNAUTHENTICATED", "INVALID_API_KEY"],
    patterns: [
      /\b(oauth|access|auth(entication)?|api)[ _-]?(token|key)\b[^.\n]*\b(expired|invalid|revoked)\b/i,
      /\b(credentials|sign[- ]?in|login session)\b[^.\n]*\b(expired|revoked)\b/i,
      /\b(api error|status|http)\b[: ]*401\b|\b401 unauthori[sz]ed\b/i,
      /\bplease run \/login\b/i,
    ],
  },
  {
    kind: "rate_limited",
    label: "Provider rate limit",
    codes: ["RATE_LIMITED", "USAGE_LIMIT", "OVERLOADED"],
    patterns: [
      /\b(hit|reached|exceeded)\b[^.\n]*\brate[- ]?limit\b|\brate[- ]?limit(ed)?\b[^.\n]*\b(hit|reached|exceeded|retry)\b|\brate_limit_error\b/i,
      /\b(api error|status|http)\b[: ]*429\b|\btoo many requests\b/i,
      /\b(hit|reached)\b[^.\n]*\busage limit\b/i,
      /\b(api|server|model|provider)\b[^.\n]*\boverloaded\b|\boverloaded_error\b/i,
    ],
  },
  {
    kind: "main_broken",
    label: "Main branch is broken",
    codes: ["MAIN_BROKEN", "BASE_CI_RED"],
    patterns: [
      /\b(origin\/)?main\b[^.\n]*\b(broken|red|failing|fails|does not build)\b/i,
      /\b(ci|checks?|build)\b[^.\n]*\bon (origin\/)?main\b[^.\n]*\b(red|fail(s|ing|ed)?)\b/i,
    ],
  },
];

export function sharedBlockerCause(input: {
  code?: string | null;
  text?: string | null;
}): SharedBlockerCause | null {
  const code = (input.code ?? "").toUpperCase();
  const text = input.text ?? "";
  for (const cause of CAUSES)
    if (
      (code && cause.codes.includes(code)) ||
      cause.patterns.some((p) => p.test(text))
    )
      return { kind: cause.kind, label: cause.label };
  return null;
}

export function normalizeRepository(
  repository: string | null | undefined,
): string {
  return (repository ?? "")
    .trim()
    .toLowerCase()
    .replace(/^[a-z+]+:\/\//, "")
    .replace(/^[^@/]+@/, "")
    .replace(/^([^/:]+):(?!\d)/, "$1/")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
}

export function sharedBlockerKey(scope: {
  workspace: string;
  kind: SharedBlockerKind;
  repository?: string | null;
}): string {
  const base = `${scope.workspace}|${scope.kind}`;
  return scope.kind === "main_broken"
    ? `${base}|${normalizeRepository(scope.repository)}`
    : base;
}

export const SHARED_BLOCKER_OPTIONS = [
  {
    label: "Retry all",
    description: "The cause is fixed. Resume every blocked worker.",
  },
  {
    label: "Dismiss",
    description:
      "Close the card. The blocked workers resume and report again if the cause stays.",
  },
] as const;

export function sharedBlockerQuestion(
  cause: SharedBlockerCause,
  workers: number,
): string {
  return `${cause.label}: ${workers} ${workers === 1 ? "worker is" : "workers are"} blocked`;
}

export type SharedBlockerOutcome = "resolved" | "dismissed";

export function sharedBlockerResumeNote(
  cause: SharedBlockerCause,
  outcome: SharedBlockerOutcome,
): string {
  return outcome === "dismissed"
    ? `The shared blocker "${cause.label}" was dismissed. Try to continue your work, and report again if the cause stays.`
    : `The shared blocker "${cause.label}" is resolved. Continue your work.`;
}

const WAIT_PREFIX = "Waits on the shared blocker card ";

export function sharedBlockerWaitText(
  shortId: string | null | undefined,
  cause: SharedBlockerCause,
): string {
  return `${WAIT_PREFIX}${shortId ?? ""}: ${cause.label}`;
}

export function isSharedBlockerWaitText(text: string | null | undefined) {
  return !!text && text.startsWith(WAIT_PREFIX);
}

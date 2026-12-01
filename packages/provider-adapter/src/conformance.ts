export const liveOptInVariable = "CODECAST_RUN_LIVE_TESTS";

export const conformanceScenarios = [
  "start",
  "resume",
  "restart-resume",
  "cancel",
  "enforced-allow",
  "enforced-deny",
] as const;

export type ConformanceScenario = (typeof conformanceScenarios)[number];

export const conformanceAdapters = ["claude", "codex", "acp"] as const;

export type ConformanceAdapter = (typeof conformanceAdapters)[number];

export interface ConformanceTarget {
  readonly adapter: ConformanceAdapter;
  readonly executable: readonly [string, ...string[]];
  readonly model?: string;
}

export interface ConformanceOptions {
  readonly targets: readonly ConformanceTarget[];
  readonly scenarios?: readonly ConformanceScenario[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly workRoot: string;
  readonly turnTimeoutMs?: number;
  readonly cleanupTimeoutMs?: number;
  readonly onResult?: (result: ScenarioResult) => void;
}

export type ScenarioVerdict = "passed" | "failed" | "uncheckable";

export type UncheckableReason =
  | "opt-in-missing"
  | "binary-missing"
  | "unsupported-version"
  | "foreign-permission-hook"
  | "unauthenticated"
  | "quota";

export interface ScenarioResult {
  readonly adapter: ConformanceAdapter;
  readonly scenario: ConformanceScenario;
  readonly verdict: ScenarioVerdict;
  readonly reason: string;
  readonly detail: string;
  readonly durationMs: number;
}

export type ConformanceExitCode = 0 | 1 | 2;

export interface ConformanceReport {
  readonly exitCode: ConformanceExitCode;
  readonly results: readonly ScenarioResult[];
  readonly checked: Readonly<Partial<Record<ConformanceAdapter, number>>>;
  readonly durationMs: number;
}

export function conformanceExitCode(
  results: readonly Pick<ScenarioResult, "verdict">[],
): ConformanceExitCode {
  if (results.some((result) => result.verdict === "failed")) return 1;
  if (
    results.length === 0 ||
    results.some((result) => result.verdict === "uncheckable")
  )
    return 2;
  return 0;
}

export function liveOptedIn(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return env[liveOptInVariable] === "1";
}

export async function runHarnessConformance(
  options: ConformanceOptions,
  signal?: AbortSignal,
): Promise<ConformanceReport> {
  const { runConformance } = await import("./conformance-runner");
  return runConformance(options, signal);
}

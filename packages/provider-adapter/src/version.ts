export const MIN_PROVIDER_VERSIONS = {
  claude: "2.1.319",
  codex: "0.153.4",
  grok: "1.0.13",
  antigravity: "1.5.21",
} as const;

export const ACP_PROVIDER_AGENTS = ["grok", "antigravity"] as const;
export type AcpProviderAgent = (typeof ACP_PROVIDER_AGENTS)[number];

export function isAcpProviderAgent(agent: string): agent is AcpProviderAgent {
  return (ACP_PROVIDER_AGENTS as readonly string[]).includes(agent);
}

export const MAX_EXCLUSIVE_PROVIDER_VERSIONS = {
  claude: "3.0.0",
  codex: "1.0.0",
} as const;

export type SupportedProviderAgent = keyof typeof MIN_PROVIDER_VERSIONS;

export type VersionRangeResult =
  | "supported"
  | "too-old"
  | "too-new"
  | "unparseable";

type ParsedSemver = {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
};

const semverPattern =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const numericIdentifier = /^\d+$/u;

export function parseSemver(version: string): ParsedSemver | undefined {
  const match = semverPattern.exec(version.trim());
  if (!match) return undefined;
  const prerelease = match[4]?.split(".") ?? [];
  if (prerelease.some((part) => /^0\d+$/u.test(part))) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  };
}

function comparePrerelease(
  left: readonly string[],
  right: readonly string[],
): number {
  if (left.length === 0 && right.length === 0) return 0;
  if (left.length === 0) return 1;
  if (right.length === 0) return -1;
  const limit = Math.min(left.length, right.length);
  for (let index = 0; index < limit; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (a === b) continue;
    const aNumeric = numericIdentifier.test(a);
    const bNumeric = numericIdentifier.test(b);
    if (aNumeric && bNumeric) return Number(a) - Number(b);
    if (aNumeric) return -1;
    if (bNumeric) return 1;
    return a < b ? -1 : 1;
  }
  return left.length - right.length;
}

function compareCore(left: ParsedSemver, right: ParsedSemver): number {
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  return left.patch - right.patch;
}

export function compareSemver(left: string, right: string): number | undefined {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) return undefined;
  const core = compareCore(a, b);
  if (core !== 0) return core;
  return comparePrerelease(a.prerelease, b.prerelease);
}

export function meetsMinVersion(version: string, minVersion: string): boolean {
  const compared = compareSemver(version, minVersion);
  return compared !== undefined && compared >= 0;
}

export function checkProviderVersion(
  agent: "claude" | "codex",
  version: string,
): VersionRangeResult {
  const parsed = parseSemver(version);
  if (!parsed) return "unparseable";
  if (!meetsMinVersion(version, MIN_PROVIDER_VERSIONS[agent])) return "too-old";
  const upper = parseSemver(MAX_EXCLUSIVE_PROVIDER_VERSIONS[agent])!;
  if (compareCore(parsed, upper) >= 0) return "too-new";
  return "supported";
}

export function isSupportedProviderVersion(
  agent: string,
  version: string,
): boolean {
  if (isAcpProviderAgent(agent))
    return version === MIN_PROVIDER_VERSIONS[agent];
  if (agent === "claude" || agent === "codex")
    return checkProviderVersion(agent, version) === "supported";
  return false;
}

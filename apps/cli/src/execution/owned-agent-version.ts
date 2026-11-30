import { execFileAsync } from "../proc.js";

export const OWNED_VERSION_TIMEOUT_MS = 10_000;

export type OwnedVersionCheck =
  | { status: "match"; version: string }
  | { status: "mismatch"; version: string }
  | { status: "unreadable"; reason: string }
  | { status: "missing" }
  | { status: "timeout" };

export type VersionCommand = readonly [string, ...string[]];

export type VersionRun = (
  argv: VersionCommand,
  timeoutMs: number,
) => Promise<string>;

const runVersion: VersionRun = async ([file, ...args], timeoutMs) =>
  (
    await execFileAsync(file, args, {
      encoding: "utf8",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    })
  ).stdout;

class VersionTimeout extends Error {}

function classify(error: unknown): OwnedVersionCheck {
  if (error instanceof VersionTimeout) return { status: "timeout" };
  const failure = error as {
    code?: unknown;
    killed?: unknown;
    signal?: unknown;
  };
  if (failure?.code === "ENOENT") return { status: "missing" };
  if (failure?.killed === true || typeof failure?.signal === "string")
    return { status: "timeout" };
  return {
    status: "unreadable",
    reason: error instanceof Error ? error.message : String(error),
  };
}

export async function checkOwnedVersion(
  argv: VersionCommand,
  expected: string,
  timeoutMs = OWNED_VERSION_TIMEOUT_MS,
  run: VersionRun = runVersion,
): Promise<OwnedVersionCheck> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new VersionTimeout()), timeoutMs);
    timer.unref?.();
  });
  try {
    const output = await Promise.race([run(argv, timeoutMs), deadline]);
    const version = /\d+\.\d+\.\d+/u.exec(output)?.[0];
    if (!version)
      return { status: "unreadable", reason: "no version in the output" };
    return version === expected
      ? { status: "match", version }
      : { status: "mismatch", version };
  } catch (error) {
    return classify(error);
  } finally {
    clearTimeout(timer);
  }
}

export function describeVersionCheck(
  agent: string,
  expected: string,
  check: OwnedVersionCheck,
): string {
  switch (check.status) {
    case "match":
      return `${agent} ${check.version} runs owned sessions`;
    case "mismatch":
      return `${agent} ${check.version} is not ${expected}; its sessions keep the legacy start`;
    case "missing":
      return `${agent} is not installed; its sessions keep the legacy start`;
    case "timeout":
      return `${agent} did not report its version in time; its sessions keep the legacy start`;
    case "unreadable":
      return `${agent} version could not be read (${check.reason}); its sessions keep the legacy start`;
  }
}

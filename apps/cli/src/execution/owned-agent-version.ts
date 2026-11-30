import { spawn } from "../proc.js";

export type OwnedVersionCheck =
  | { status: "match"; version: string }
  | { status: "mismatch"; version: string }
  | { status: "unreadable"; reason: string }
  | { status: "missing" }
  | { status: "timeout" };

export type VersionCommand = readonly [string, ...string[]];

export type VersionRun = (
  argv: VersionCommand,
  signal: AbortSignal,
) => Promise<string>;

const maxVersionOutput = 4_096;

const runVersion: VersionRun = ([file, ...args], signal) =>
  new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      stdio: ["ignore", "pipe", "ignore"],
      detached: true,
    });
    let output = "";
    const stopGroup = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {}
    };
    signal.addEventListener("abort", stopGroup, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (output.length < maxVersionOutput) output += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      signal.removeEventListener("abort", stopGroup);
      if (code === 0) resolve(output);
      else reject(new Error(`the version command exited with ${code}`));
    });
  });

class VersionTimeout extends Error {}

function classify(error: unknown): OwnedVersionCheck {
  if (error instanceof VersionTimeout) return { status: "timeout" };
  if ((error as { code?: unknown })?.code === "ENOENT")
    return { status: "missing" };
  return {
    status: "unreadable",
    reason: error instanceof Error ? error.message : String(error),
  };
}

const versionToken = /\b\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/u;

export async function checkOwnedVersion(
  argv: VersionCommand,
  expected: string,
  timeoutMs: number,
  run: VersionRun = runVersion,
): Promise<OwnedVersionCheck> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const deadline = new Promise<never>((_, reject) =>
    controller.signal.addEventListener(
      "abort",
      () => reject(new VersionTimeout()),
      { once: true },
    ),
  );
  const probe = run(argv, controller.signal);
  probe.catch(() => {});
  deadline.catch(() => {});
  try {
    const output = await Promise.race([probe, deadline]);
    const version = versionToken.exec(output)?.[0];
    if (!version)
      return { status: "unreadable", reason: "no version in the output" };
    return version === expected
      ? { status: "match", version }
      : { status: "mismatch", version };
  } catch (error) {
    return classify(error);
  } finally {
    clearTimeout(timer);
    controller.abort();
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

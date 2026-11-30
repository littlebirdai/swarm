import { meetsMinVersion } from "@codecast/provider-adapter";
import { spawn } from "../proc.js";

export type OwnedGateState =
  | { readonly status: "unknown" }
  | { readonly status: "probing" }
  | {
      readonly status: "supported";
      readonly version: string;
      readonly capabilities?: readonly string[];
    }
  | {
      readonly status: "unsupported";
      readonly reason: "version-too-old" | "missing-capability";
      readonly version?: string;
      readonly minVersion: string;
      readonly missingCapability?: string;
    }
  | {
      readonly status: "failed";
      readonly reason: "missing" | "timeout" | "unreadable" | "probe-error";
      readonly detail?: string;
    };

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

function classify(
  error: unknown,
): Extract<OwnedGateState, { status: "failed" }> {
  if (error instanceof VersionTimeout)
    return { status: "failed", reason: "timeout" };
  if ((error as { code?: unknown })?.code === "ENOENT")
    return { status: "failed", reason: "missing" };
  return {
    status: "failed",
    reason: "unreadable",
    detail: error instanceof Error ? error.message : String(error),
  };
}

const versionToken = /\b\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/u;

export function codexVersionCommand(command: VersionCommand): VersionCommand {
  const args =
    command.length > 1 && command.at(-1) === "app-server"
      ? command.slice(0, -1)
      : command;
  return [args[0]!, ...args.slice(1), "--version"];
}

export async function checkOwnedVersion(
  argv: VersionCommand,
  minVersion: string,
  timeoutMs: number,
  run: VersionRun = runVersion,
): Promise<OwnedGateState> {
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
      return {
        status: "failed",
        reason: "unreadable",
        detail: "no version in the output",
      };
    return meetsMinVersion(version, minVersion)
      ? { status: "supported", version }
      : {
          status: "unsupported",
          reason: "version-too-old",
          version,
          minVersion,
        };
  } catch (error) {
    return classify(error);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export function describeOwnedGateState(
  agent: string,
  minVersion: string,
  state: OwnedGateState,
): string {
  switch (state.status) {
    case "unknown":
      return `${agent} has not been checked for owned sessions yet`;
    case "probing":
      return `Checking ${agent} version for owned sessions`;
    case "supported":
      return `${agent} ${state.version} runs owned sessions (minimum ${minVersion})`;
    case "unsupported":
      return state.reason === "missing-capability"
        ? `${agent}${state.version ? ` ${state.version}` : ""} is missing required capability "${state.missingCapability ?? "unknown"}" for owned sessions`
        : `${agent} ${state.version ?? "unknown"} is below the minimum supported version ${state.minVersion}; upgrade ${agent} to run owned sessions`;
    case "failed":
      switch (state.reason) {
        case "missing":
          return `${agent} is not installed; install ${agent} ${minVersion} or newer to run owned sessions`;
        case "timeout":
          return `${agent} did not report its version in time`;
        case "unreadable":
          return `${agent} version could not be read (${state.detail ?? "unknown error"})`;
        case "probe-error":
          return `${agent} version check failed (${state.detail ?? "unknown error"})`;
      }
  }
}

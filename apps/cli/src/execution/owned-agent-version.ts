import {
  MAX_EXCLUSIVE_PROVIDER_VERSIONS,
  MIN_PROVIDER_VERSIONS,
  checkProviderVersion,
  compareSemver,
  isAcpProviderAgent,
  type SupportedProviderAgent,
  type VersionRangeResult,
} from "@codecast/provider-adapter";
import { realpathSync, statSync } from "node:fs";
import { agentSpawnPath } from "../agentSpawnPath.js";
import { ownedProviderEnv } from "./provider-env.js";

export function versionStamp(command: string): string {
  const binary = Bun.which(command, { PATH: agentSpawnPath() });
  if (!binary) return "missing";
  try {
    const target = realpathSync(binary);
    const { mtimeMs, ino } = statSync(target);
    return `${target}:${mtimeMs}:${ino}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return "missing";
  }
}
import { spawn } from "../proc.js";

export type OwnedGateState =
  | { readonly status: "unknown" }
  | { readonly status: "probing" }
  | {
      readonly status: "supported";
      readonly version: string;
    }
  | {
      readonly status: "unsupported";
      readonly reason: "version-too-old" | "version-too-new" | "unparseable";
      readonly version: string;
      readonly minVersion: string;
      readonly maxExclusiveVersion?: string;
    }
  | {
      readonly status: "failed";
      readonly reason: "missing" | "timeout" | "unreadable" | "probe-error";
      readonly detail?: string;
    };

const allowedGateTransitions: Record<
  OwnedGateState["status"],
  readonly OwnedGateState["status"][]
> = {
  unknown: ["probing", "supported", "failed", "unknown"],
  probing: ["supported", "unsupported", "failed", "unknown"],
  failed: ["probing", "failed", "unknown"],
  supported: ["supported", "unknown"],
  unsupported: ["unsupported", "unknown"],
};

export function transitionGate(
  current: OwnedGateState,
  next: OwnedGateState,
): OwnedGateState {
  if (!allowedGateTransitions[current.status].includes(next.status)) {
    throw new Error(
      `Invalid owned gate transition: ${current.status} -> ${next.status}`,
    );
  }
  return next;
}

export type VersionCommand = readonly [string, ...string[]];

export type VersionRun = (
  argv: VersionCommand,
  signal: AbortSignal,
) => Promise<string>;

const maxVersionOutput = 4_096;

const runVersion = (
  [file, ...args]: VersionCommand,
  signal: AbortSignal,
  agent: SupportedProviderAgent,
): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      stdio: ["ignore", "pipe", "ignore"],
      detached: true,
      env: ownedProviderEnv(agent, undefined),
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
    reason: "probe-error",
    detail: error instanceof Error ? error.message : String(error),
  };
}

const versionToken =
  /(?:^|[\s/])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?=$|[\s)])/u;

export function codexVersionCommand(command: VersionCommand): VersionCommand {
  const args =
    command.length > 1 && command.at(-1) === "app-server"
      ? command.slice(0, -1)
      : command;
  return [args[0]!, ...args.slice(1), "--version"];
}

function checkVersionRange(
  agent: SupportedProviderAgent,
  version: string,
): VersionRangeResult {
  if (!isAcpProviderAgent(agent)) return checkProviderVersion(agent, version);
  const compared = compareSemver(version, MIN_PROVIDER_VERSIONS[agent]);
  if (compared === undefined) return "unparseable";
  return compared === 0 ? "supported" : compared < 0 ? "too-old" : "too-new";
}

export function ownedVersionIsExact(agent: SupportedProviderAgent): boolean {
  return isAcpProviderAgent(agent);
}

function maxExclusiveVersion(agent: SupportedProviderAgent) {
  return isAcpProviderAgent(agent)
    ? undefined
    : MAX_EXCLUSIVE_PROVIDER_VERSIONS[agent];
}

export async function checkOwnedVersion(
  argv: VersionCommand,
  agent: SupportedProviderAgent,
  timeoutMs: number,
  run?: VersionRun,
  signal?: AbortSignal,
): Promise<OwnedGateState> {
  const minVersion = MIN_PROVIDER_VERSIONS[agent];
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const deadline = new Promise<never>((_, reject) =>
    controller.signal.addEventListener(
      "abort",
      () => reject(new VersionTimeout()),
      { once: true },
    ),
  );
  const probe = run
    ? run(argv, controller.signal)
    : runVersion(argv, controller.signal, agent);
  probe.catch(() => {});
  deadline.catch(() => {});
  try {
    const output = await Promise.race([probe, deadline]);
    const version = versionToken.exec(output)?.[1];
    if (!version)
      return {
        status: "unsupported",
        reason: "unparseable",
        version: "",
        minVersion,
      };
    const verdict = checkVersionRange(agent, version);
    if (verdict === "supported") return { status: "supported", version };
    if (verdict === "unparseable")
      return {
        status: "unsupported",
        reason: "unparseable",
        version,
        minVersion,
      };
    if (verdict === "too-new") {
      return {
        status: "unsupported",
        reason: "version-too-new",
        version,
        minVersion,
        ...(maxExclusiveVersion(agent)
          ? { maxExclusiveVersion: maxExclusiveVersion(agent) }
          : {}),
      };
    }
    return {
      status: "unsupported",
      reason: "version-too-old",
      version,
      minVersion,
    };
  } catch (error) {
    return classify(error);
  } finally {
    signal?.removeEventListener("abort", abort);
    clearTimeout(timer);
    controller.abort();
  }
}

export function describeOwnedGateState(
  agent: string,
  minVersion: string,
  state: OwnedGateState,
  exactVersion = false,
): string {
  switch (state.status) {
    case "unknown":
      return `${agent} has not been checked for owned sessions yet`;
    case "probing":
      return `Checking ${agent} version for owned sessions`;
    case "supported":
      return exactVersion
        ? `${agent} ${state.version} runs owned sessions (verified version ${minVersion})`
        : `${agent} ${state.version} runs owned sessions (minimum ${minVersion})`;
    case "unsupported":
      if (state.reason === "unparseable")
        return `${agent} reported an unparseable version`;
      if (exactVersion)
        return `${agent} ${state.version} is not the verified version ${state.minVersion}; owned sessions run only on ${state.minVersion}`;
      if (state.reason === "version-too-new" && !state.maxExclusiveVersion)
        return `${agent} ${state.version} is newer than the verified version ${state.minVersion}; owned sessions run only on ${state.minVersion}`;
      return state.reason === "version-too-new"
        ? `${agent} ${state.version} is at or above unsupported major version ${state.maxExclusiveVersion}`
        : `${agent} ${state.version} is below the minimum supported version ${state.minVersion}; upgrade ${agent} to run owned sessions`;
    case "failed":
      switch (state.reason) {
        case "missing":
          return exactVersion
            ? `${agent} is not installed; install ${agent} ${minVersion} to run owned sessions`
            : `${agent} is not installed; install ${agent} ${minVersion} or newer to run owned sessions`;
        case "timeout":
          return `${agent} did not report its version in time`;
        case "unreadable":
          return `${agent} version could not be read (${state.detail ?? "unknown error"})`;
        case "probe-error":
          return `${agent} version check failed (${state.detail ?? "unknown error"})`;
      }
  }
}

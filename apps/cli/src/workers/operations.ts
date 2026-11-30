import { reportUnroutableProbe } from "../slowSync.js";
import { validProbePayload, type ProbePayload } from "./probe-validate.js";

export {
  WORKER_KINDS,
  safeTmuxFormat,
  validTmuxRead,
  validProbePayload,
  validProbeResult,
  type WorkerKind,
  type ProbeOperation,
  type ProbeOptions,
  type ProbePayload,
  type ProbeResult,
} from "./probe-validate.js";

export function probeForExec(
  file: string,
  args: string[],
  options: unknown,
): ProbePayload | null {
  const operation = (
    {
      ps: "ps",
      tmux: "tmux",
      lsappinfo: "lsappinfo",
      launchctl: "launchctl",
      security: "keychain",
    } as const
  )[file];
  if (!operation) return null;
  const payload = { operation, args, options: options ?? {} };
  if (validProbePayload(payload)) return payload;
  reportUnroutableProbe(operation, args, payload.options);
  return null;
}

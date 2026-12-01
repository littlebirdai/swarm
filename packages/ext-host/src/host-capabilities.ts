import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { internalHostRefusal } from "@codecast/network/internalHost";

export type HostGrant = {
  readonly capabilities: readonly string[];
  readonly grantedByMachineOwner: boolean;
  readonly machineId: string;
};

export type HostCheck<T = {}> =
  | ({ readonly ok: true } & T)
  | {
      readonly ok: false;
      readonly capability: string;
      readonly reason: string;
    };

const UNRESTRICTED = "host.unrestricted";
const AGENT = /^[A-Za-z0-9_.-]+$/;

function missing(capability: string, reason?: string): HostCheck<never> {
  return {
    ok: false,
    capability,
    reason: reason ?? `Missing capability: ${capability}`,
  };
}

export function unrestrictedHonored(
  grant: HostGrant,
  currentMachineId: string,
): boolean {
  return (
    grant.capabilities.includes(UNRESTRICTED) &&
    grant.grantedByMachineOwner === true &&
    typeof currentMachineId === "string" &&
    currentMachineId.length > 0 &&
    grant.machineId === currentMachineId
  );
}

function grantedValues(grant: HostGrant, prefix: string): string[] {
  return grant.capabilities
    .filter((capability) => capability.startsWith(prefix))
    .map((capability) => capability.slice(prefix.length))
    .filter((value) => value.length > 0 && !value.includes("*"));
}

export function canonicalPath(target: string): string | undefined {
  if (!isAbsolute(target) || target.includes("\0")) return undefined;
  const lexical = resolve(target);
  const pending: string[] = [];
  let probe = lexical;
  for (;;) {
    try {
      const real = realpathSync(probe);
      return pending.length ? join(real, ...pending.reverse()) : real;
    } catch {
      if (lstatSync(probe, { throwIfNoEntry: false }) !== undefined)
        return undefined;
      const parent = dirname(probe);
      if (parent === probe) return undefined;
      pending.push(basename(probe));
      probe = parent;
    }
  }
}

function contains(root: string, target: string): boolean {
  return (
    target === root || target.startsWith(root.endsWith(sep) ? root : root + sep)
  );
}

export function checkFs(
  grant: HostGrant,
  currentMachineId: string,
  target: string,
): HostCheck<{ readonly path: string }> {
  const path = canonicalPath(target);
  if (path === undefined)
    return missing(`host.fs:${target}`, "Path must be absolute and resolvable");
  if (unrestrictedHonored(grant, currentMachineId)) return { ok: true, path };
  for (const root of grantedValues(grant, "host.fs:")) {
    if (!isAbsolute(root)) continue;
    let realRoot: string;
    try {
      realRoot = realpathSync(root);
    } catch {
      continue;
    }
    if (contains(realRoot, path)) return { ok: true, path };
  }
  return missing(`host.fs:${path}`, `Missing capability: host.fs for ${path}`);
}

export function checkExec(
  grant: HostGrant,
  currentMachineId: string,
  command: unknown,
  args: unknown,
): HostCheck<{ readonly argv: readonly string[] }> {
  if (
    typeof command !== "string" ||
    !isAbsolute(command) ||
    command.includes("\0")
  )
    return missing(
      `host.exec:${String(command)}`,
      "Command must be an absolute binary path",
    );
  if (
    !Array.isArray(args) ||
    args.some((arg) => typeof arg !== "string" || arg.includes("\0"))
  )
    return missing(
      `host.exec:${command}`,
      "Arguments must be an array of strings",
    );
  const argv = [command, ...(args as string[])];
  if (unrestrictedHonored(grant, currentMachineId)) return { ok: true, argv };
  return grantedValues(grant, "host.exec:").includes(command)
    ? { ok: true, argv }
    : missing(`host.exec:${command}`);
}

export function checkHostNet(
  grant: HostGrant,
  currentMachineId: string,
  target: string,
): HostCheck<{ readonly url: string }> {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return missing(`host.net:${target}`, "Invalid URL");
  }
  const capability = `host.net:${url.origin}`;
  if (url.protocol !== "https:" && url.protocol !== "http:")
    return missing(capability, `${url.protocol} is not allowed`);
  if (unrestrictedHonored(grant, currentMachineId))
    return { ok: true, url: url.href };
  if (url.protocol !== "https:")
    return missing(capability, "Only https is allowed");
  if (url.username || url.password)
    return missing(capability, "Credentials in URL are refused");
  const refusal = internalHostRefusal(url.href);
  if (refusal !== null) return missing(capability, `Refused host: ${refusal}`);
  return grantedValues(grant, "host.net:").includes(url.origin)
    ? { ok: true, url: url.href }
    : missing(capability);
}

export function checkProvider(
  grant: HostGrant,
  currentMachineId: string,
  agent: unknown,
): HostCheck<{ readonly agent: string }> {
  if (typeof agent !== "string" || !AGENT.test(agent))
    return missing(`provider:${String(agent)}`, "Invalid agent name");
  if (unrestrictedHonored(grant, currentMachineId)) return { ok: true, agent };
  return grantedValues(grant, "provider:").includes(agent)
    ? { ok: true, agent }
    : missing(`provider:${agent}`);
}

const ENV_ALLOWED = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TZ",
  "TERM",
  "NO_COLOR",
]);

const ENV_SECRET =
  /(?:^|_)(?:API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIALS?|PRIVATE_KEY|SESSION|COOKIE|AUTH)(?:_|$)|^(?:AWS|GITHUB|GH|CONVEX|OPENAI|ANTHROPIC|GOOGLE|AZURE|NPM|STRIPE|SLACK)_/i;

export function scrubHostEnv(
  env: Readonly<Record<string, string | undefined>>,
  allowed: readonly string[] = [],
): Record<string, string> {
  const keep = new Set([...ENV_ALLOWED, ...allowed]);
  const scrubbed: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || !keep.has(key) || ENV_SECRET.test(key)) continue;
    scrubbed[key] = value;
  }
  return scrubbed;
}

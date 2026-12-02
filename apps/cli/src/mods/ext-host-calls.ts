import type { HostGrant } from "@codecast/ext-host";
import { checkExtCapability } from "@codecast/mods/ext-grants";
import { OBJECT_SHORT_ID_RE } from "@codecast/mods/mods";

export type LocalGrant = {
  state: string;
  capabilities: string[];
  machine_id?: string;
  granted_by_machine_owner?: boolean;
};

const UNRESTRICTED = "host.unrestricted";
const OBJECT_PREFIX_RE = /^[a-z]{2,8}$/;
const RUN_OUTPUT_LIMIT = 1024 * 1024;
const RUN_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "LANG",
  "TMPDIR",
  "CODECAST_DIR",
];

export function hostGrantOf(grant: LocalGrant): HostGrant {
  return {
    capabilities: [...grant.capabilities],
    grantedByMachineOwner: grant.granted_by_machine_owner === true,
    machineId: grant.machine_id ?? "",
  };
}

export function grantAllows(
  grant: HostGrant,
  extensionId: string,
  capability: string,
  machineId: string,
): { allowed: true } | { allowed: false; message: string } {
  const capabilities = grant.capabilities.filter(
    (c) => c !== UNRESTRICTED || grant.grantedByMachineOwner === true,
  );
  const decision = checkExtCapability(
    {
      phase: "granted",
      capabilities,
      workspace: "",
      extensionId,
      machineId: grant.machineId || undefined,
    },
    capability,
    { machineId },
  );
  return decision.allowed
    ? { allowed: true }
    : { allowed: false, message: decision.message };
}

type ObjectFields = {
  title?: string;
  status?: string;
  fields?: Record<string, unknown>;
  body?: string;
};

function objectFields(args: Record<string, unknown>): ObjectFields {
  const out: ObjectFields = {};
  for (const key of ["title", "status", "body"] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== "string") throw new Error(`${key} must be a string`);
    out[key] = value;
  }
  const fields = args.fields;
  if (fields !== undefined) {
    if (!fields || typeof fields !== "object" || Array.isArray(fields))
      throw new Error("fields must be an object");
    out.fields = fields as Record<string, unknown>;
  }
  return out;
}

export function objectCreateBody(args: Record<string, unknown>): {
  prefix: string;
  title: string;
} & ObjectFields {
  const prefix = args.prefix;
  if (typeof prefix !== "string" || !OBJECT_PREFIX_RE.test(prefix))
    throw new Error("prefix must be 2 to 8 lowercase letters");
  const fields = objectFields(args);
  if (!fields.title) throw new Error("an object needs a title");
  return { prefix, ...fields, title: fields.title };
}

export function objectUpdateBody(args: Record<string, unknown>): {
  prefix: string;
  body: { short_id: string } & ObjectFields;
} {
  const shortId = args.short_id;
  const match =
    typeof shortId === "string" ? OBJECT_SHORT_ID_RE.exec(shortId) : null;
  if (!match || typeof shortId !== "string")
    throw new Error("short_id must look like <prefix>-<number>");
  return {
    prefix: match[1],
    body: { short_id: shortId, ...objectFields(args) },
  };
}

function runEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of RUN_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export async function runCommand(
  argv: string[],
  opts: { cwd?: unknown; timeoutMs?: unknown },
  signal: AbortSignal,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(argv, {
    cwd: typeof opts.cwd === "string" ? opts.cwd : undefined,
    env: runEnv(),
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const kill = () => proc.kill();
  signal.addEventListener("abort", kill, { once: true });
  const timer =
    typeof opts.timeoutMs === "number" && opts.timeoutMs > 0
      ? setTimeout(kill, opts.timeoutMs)
      : null;
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return {
      code,
      stdout: stdout.slice(0, RUN_OUTPUT_LIMIT),
      stderr: stderr.slice(0, RUN_OUTPUT_LIMIT),
    };
  } finally {
    if (timer) clearTimeout(timer);
    signal.removeEventListener("abort", kill);
  }
}

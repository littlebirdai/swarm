import {
  startExtHost,
  type ExtHostClient,
  type HostCodecastCall,
  type HostGrant,
} from "@codecast/ext-host";
import { checkExtCapability } from "@codecast/mods/ext-grants";
import { resolveCastInvocation } from "../castInvocation.js";
import { localDeviceName, localHash } from "./local-identity.js";

export type LocalGrant = {
  state: string;
  capabilities: string[];
  machine_id?: string;
  granted_by_machine_owner?: boolean;
};

type LocalMod = {
  id: string;
  name: string;
  title?: string;
  rev: number;
  enabled: boolean;
  local_code: string;
  manifest: unknown;
  local_off?: string[];
  grant?: LocalGrant | null;
};

export type LocalState = "running" | "off" | "failed";

type Running = {
  key: string;
  grant: HostGrant;
  ready: boolean;
  pid?: number;
  hooks: string[];
};

export type ExtHostRuntimeDeps = {
  endpoint: () => { siteUrl: string; apiToken: string } | null;
  log: (message: string) => void;
  machineId: string;
  castArgv?: string[];
};

const SYNC_MS = 30_000;
const CALL_POLL_MS = 10_000;
const TICK_MS = 1_000;
const LOG_FLUSH_MS = 3_000;
const CALL_TIMEOUT_MS = 5 * 60_000;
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
  const decision = checkExtCapability(
    {
      phase: "granted",
      capabilities: [...grant.capabilities],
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

function runEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of RUN_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

async function runCommand(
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

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function startLocalMods(deps: ExtHostRuntimeDeps): {
  stop: () => Promise<void>;
  wakeCalls: () => void;
} {
  const running = new Map<string, Running>();
  const logBuffer = new Map<string, { level: string; text: string }[]>();
  const device = localDeviceName();
  const invocation = resolveCastInvocation();
  const castArgv = deps.castArgv ?? [invocation.cmd, ...invocation.prefixArgs];
  const reported = new Map<string, string>();
  const warnedEvents = new Set<string>();
  let stopped = false;
  let syncing = false;

  const post = async (urlPath: string, body: Record<string, unknown>) => {
    const ep = deps.endpoint();
    if (!ep) throw new Error("not logged in");
    const res = await fetch(`${ep.siteUrl}${urlPath}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_token: ep.apiToken, ...body }),
      signal: AbortSignal.timeout(20_000),
    });
    const json = (await res
      .json()
      .catch(() => ({ error: `HTTP ${res.status}` }))) as any;
    if (json?.error) throw new Error(String(json.error));
    return json;
  };

  const report = (name: string, state: LocalState, error?: string) => {
    const key = `${state}:${error ?? ""}`;
    if (reported.get(name) === key) return;
    reported.set(name, key);
    post("/cli/mods/local-report", {
      name,
      device_name: device,
      state,
      ...(error ? { error: error.slice(0, 500) } : {}),
    }).catch(() => reported.delete(name));
  };

  const queueLog = (name: string, level: string, text: string) => {
    const list = logBuffer.get(name) ?? [];
    list.push({ level, text: text.slice(0, 4000) });
    logBuffer.set(name, list.slice(-50));
  };

  const flushLogs = () => {
    for (const [name, entries] of logBuffer) {
      if (!entries.length) continue;
      logBuffer.set(name, []);
      post("/cli/mods/log", { name, entries }).catch(() => {});
    }
  };

  const codecastCall = async (
    call: HostCodecastCall,
    signal: AbortSignal,
  ): Promise<unknown> => {
    const entry = running.get(call.extensionId);
    if (!entry) throw new Error("the local half is not running here");
    const need = (capability: string) => {
      const decision = grantAllows(
        call.grant,
        call.extensionId,
        capability,
        call.machineId,
      );
      if (!decision.allowed) throw new Error(decision.message);
    };
    const args = (
      call.args && typeof call.args === "object" ? call.args : {}
    ) as Record<string, unknown>;
    switch (call.method) {
      case "publish":
        await post("/cli/mods/publish-state", {
          name: call.extensionId,
          key: String(args.key),
          value: args.value,
          device_name: device,
        });
        return null;
      case "objects.create":
        need(`write:${String(args.prefix)}`);
        return post("/cli/objects/create", args);
      case "objects.update": {
        const shortId = String(args.short_id);
        need(`write:${shortId.replace(/-\d+$/, "")}`);
        await post("/cli/objects/update", args);
        return null;
      }
      case "cast": {
        need("host.exec:cast");
        const argv = Array.isArray(args.argv) ? args.argv.map(String) : [];
        return runCommand([...castArgv, ...argv], args, signal);
      }
      case "sh":
        need("host.exec:sh");
        return runCommand(
          [process.env.SHELL || "/bin/sh", "-lc", String(args.command)],
          args,
          signal,
        );
      default:
        throw new Error(`Unknown codecast call ${call.method}`);
    }
  };

  const host: ExtHostClient = startExtHost({
    machineId: deps.machineId,
    adapters: { codecast: codecastCall },
    limits: { invokeTimeoutMs: CALL_TIMEOUT_MS },
    onLog: (id, text) => {
      const level = /^\[local\] (warn|error): /.exec(text)?.[1] ?? "log";
      queueLog(id, level, text);
    },
  });

  const stopOne = (name: string, reason: string) => {
    if (!running.has(name)) return;
    running.delete(name);
    host.uninstall(name).catch(() => {});
    deps.log(`[MODS] stopped ${name}: ${reason}`);
  };

  const fail = (name: string, err: unknown, what: string) => {
    const text = errorText(err);
    queueLog(name, "error", `[local] ${what} on ${device}: ${text}`);
    report(name, "failed", text);
    stopOne(name, what);
  };

  const startOne = async (mod: LocalMod, key: string, grant: HostGrant) => {
    const entry: Running = { key, grant, ready: false, hooks: [] };
    running.set(mod.name, entry);
    try {
      await host.install({ id: mod.name, source: mod.local_code, grant });
      const started = await host.start(mod.name);
      const answer = (await host.invoke(mod.name, "init", {
        name: mod.name,
        manifest: mod.manifest ?? null,
        deviceName: device,
      })) as { hooks?: { event?: unknown }[] } | undefined;
      if (running.get(mod.name) !== entry) return;
      entry.pid = started.pid;
      entry.hooks = (answer?.hooks ?? []).map((h) => String(h?.event));
      entry.ready = true;
      queueLog(mod.name, "log", `[local] started on ${device} (${key})`);
      report(mod.name, "running");
      deps.log(`[MODS] started ${mod.name} (${key})`);
      ensureFleetWatch();
    } catch (err) {
      if (running.get(mod.name) === entry)
        fail(mod.name, err, "failed to start");
    }
  };

  const sync = async () => {
    if (syncing || stopped) return;
    syncing = true;
    try {
      let mods: LocalMod[];
      try {
        mods = (await post("/cli/mods/local", {})).mods ?? [];
      } catch {
        return;
      }
      const want = new Map<
        string,
        { mod: LocalMod; key: string; grant: HostGrant }
      >();
      const offHere = new Set<string>();
      const ungranted = new Map<string, string>();
      for (const m of mods) {
        if (!m.local_code) continue;
        if (m.local_off?.includes(device)) offHere.add(m.name);
        if (!m.enabled || offHere.has(m.name)) continue;
        if (m.grant?.state !== "granted") {
          ungranted.set(m.name, m.grant?.state ?? "missing");
          continue;
        }
        const grant = hostGrantOf(m.grant);
        const key = localHash(`${m.local_code}\n${JSON.stringify(grant)}`);
        want.set(m.name, { mod: m, key, grant });
      }
      for (const [name, r] of running) {
        const next = want.get(name);
        if (!next) {
          stopOne(
            name,
            offHere.has(name)
              ? "turned off on this machine"
              : ungranted.has(name)
                ? "its extension grant is not active"
                : "turned off",
          );
          if (!ungranted.has(name)) report(name, "off");
        } else if (next.key !== r.key) stopOne(name, "a new version");
      }
      for (const name of offHere) report(name, "off");
      for (const [name, state] of ungranted)
        report(
          name,
          "failed",
          `the extension grant is ${state}: cast mod grant ${name} allows it to run`,
        );
      for (const [name, { mod, key, grant }] of want)
        if (!running.has(name)) void startOne(mod, key, grant);
    } finally {
      syncing = false;
    }
  };

  const pump = async () => {
    const names = [...running.entries()]
      .filter(([, r]) => r.ready)
      .map(([n]) => n);
    if (!names.length) return;
    let calls: {
      id: string;
      name: string;
      method: string;
      args: unknown;
      caller?: unknown;
    }[];
    try {
      calls =
        (await post("/cli/mods/claim-calls", { names, device_name: device }))
          .calls ?? [];
    } catch {
      return;
    }
    for (const c of calls) {
      const finish = (result: { result?: unknown; error?: string }) =>
        post("/cli/mods/finish-call", { id: c.id, ...result }).catch(() => {});
      if (!running.get(c.name)?.ready) {
        void finish({ error: "the local half is not running here" });
        continue;
      }
      host
        .invoke(c.name, "call", {
          method: c.method,
          args: c.args ?? null,
          ...(c.caller ? { caller: c.caller } : {}),
        })
        .then(
          (result) => finish({ result: result ?? null }),
          (err: unknown) => finish({ error: errorText(err) }),
        );
    }
  };

  const tick = async () => {
    for (const [name, entry] of [...running]) {
      if (!entry.ready) continue;
      try {
        const status = await host.status(name);
        if (
          (status.phase !== "running" && status.phase !== "degraded") ||
          status.pid !== entry.pid
        ) {
          fail(
            name,
            new Error(status.reason ?? `the sandbox is ${status.phase}`),
            "it crashed",
          );
          continue;
        }
        await host.invoke(name, "tick", null);
      } catch (err) {
        if (running.get(name) === entry) fail(name, err, "it crashed");
      }
    }
  };

  let fleet: ReturnType<typeof Bun.spawn> | null = null;
  const listening = () =>
    [...running.entries()].filter(([name, r]) => {
      if (!r.ready || !r.hooks.includes("session.state")) return false;
      const decision = grantAllows(
        r.grant,
        name,
        "events:session.state",
        deps.machineId,
      );
      if (decision.allowed) return true;
      if (!warnedEvents.has(name)) {
        warnedEvents.add(name);
        queueLog(name, "error", `[local] session.state: ${decision.message}`);
      }
      return false;
    });
  function ensureFleetWatch(): void {
    if (fleet || stopped || !listening().length) return;
    const proc = Bun.spawn([...castArgv, "sessions", "-w", "--json"], {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
    });
    fleet = proc;
    void (async () => {
      const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader
          .read()
          .catch(() => ({ value: undefined, done: true }));
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          let ev: any;
          try {
            ev = JSON.parse(line);
          } catch {
            continue;
          }
          if (ev?.event !== "transition" || !ev.id || !ev.to) continue;
          const payload = {
            id: String(ev.id),
            from: ev.from ?? null,
            to: String(ev.to),
            ...(ev.title ? { title: String(ev.title) } : {}),
          };
          for (const [name] of listening())
            host
              .invoke(name, "event", { event: "session.state", payload })
              .catch(() => {});
        }
      }
      if (fleet === proc) fleet = null;
      if (!stopped && listening().length) setTimeout(ensureFleetWatch, 10_000);
    })();
  }

  void sync();
  const syncTimer = setInterval(() => void sync(), SYNC_MS);
  const callTimer = setInterval(() => void pump(), CALL_POLL_MS);
  const tickTimer = setInterval(() => void tick(), TICK_MS);
  const logTimer = setInterval(flushLogs, LOG_FLUSH_MS);
  return {
    wakeCalls: () => void pump(),
    stop: async () => {
      stopped = true;
      fleet?.kill();
      clearInterval(syncTimer);
      clearInterval(callTimer);
      clearInterval(tickTimer);
      clearInterval(logTimer);
      for (const name of [...running.keys()])
        stopOne(name, "the daemon is stopping");
      flushLogs();
      await host.close();
    },
  };
}

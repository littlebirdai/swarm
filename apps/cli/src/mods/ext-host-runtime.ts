import {
  startExtHost,
  type ExtHostClient,
  type HostCodecastCall,
  type HostGrant,
} from "@codecast/ext-host";
import { resolveCastInvocation } from "../castInvocation.js";
import {
  grantAllows,
  hostGrantOf,
  objectCreateBody,
  objectUpdateBody,
  runCommand,
  type LocalGrant,
} from "./ext-host-calls.js";
import { localDeviceName, localHash } from "./local-identity.js";
import { createModLifecycle } from "./mod-lifecycle.js";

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
      case "objects.create": {
        const body = objectCreateBody(args);
        need(`write:${body.prefix}`);
        return post("/cli/objects/create", body);
      }
      case "objects.update": {
        const update = objectUpdateBody(args);
        need(`write:${update.prefix}`);
        await post("/cli/objects/update", update.body);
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

  const lifecycle = createModLifecycle(host);

  const stopOne = (name: string, reason: string): Promise<void> => {
    if (!running.has(name)) return Promise.resolve();
    running.delete(name);
    deps.log(`[MODS] stopped ${name}: ${reason}`);
    return lifecycle.stop(name);
  };

  const fail = (name: string, err: unknown, what: string) => {
    const text = errorText(err);
    queueLog(name, "error", `[local] ${what} on ${device}: ${text}`);
    report(name, "failed", text);
    void stopOne(name, what);
  };

  const startOne = async (mod: LocalMod, key: string, grant: HostGrant) => {
    const entry: Running = { key, grant, ready: false, hooks: [] };
    running.set(mod.name, entry);
    try {
      const started = await lifecycle.start({
        name: mod.name,
        source: mod.local_code,
        grant,
        init: {
          name: mod.name,
          manifest: mod.manifest ?? null,
          deviceName: device,
        },
      });
      if (!started || running.get(mod.name) !== entry) return;
      const answer = started.answer as
        | { hooks?: { event?: unknown }[] }
        | undefined;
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
          void stopOne(
            name,
            offHere.has(name)
              ? "turned off on this machine"
              : ungranted.has(name)
                ? "its extension grant is not active"
                : "turned off",
          );
          if (!ungranted.has(name)) report(name, "off");
        } else if (next.key !== r.key) void stopOne(name, "a new version");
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
      await Promise.all(
        [...running.keys()].map((name) =>
          stopOne(name, "the daemon is stopping"),
        ),
      );
      await lifecycle.settled();
      flushLogs();
      await host.close();
    },
  };
}

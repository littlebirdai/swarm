import * as fs from "node:fs";
import * as path from "node:path";
import {
  describeProcessIdentity as describeIdentity,
  indexHookClaims,
  isHookRegistration,
} from "./identity";
import type {
  CachedSessionProcess,
  HookClaimEntry,
  HookClaimFileEntry,
  ProcessIdentityDeps,
  ProcessIdentityResult,
  SessionProcessHost,
  SessionProcessInfo,
} from "./types";

const PROCESS_CACHE_TTL_MS = 30_000;
const REGISTRY_PROBE_TTL_MS = 30_000;
const HOOK_CLAIM_INDEX_TTL_MS = 60_000;

export function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function makeSessionProcessCache(host: SessionProcessHost) {
  const sessionProcessCache =
    host.processCache ?? new Map<string, CachedSessionProcess>();
  const registryProbeCache = new Map<string, { at: number; reg: unknown }>();
  const registeredTmuxBySession = new Map<string, string>();
  const deadClaims = host.deadClaims ?? new Map<string, unknown>();
  const now = () => (host.now ?? Date.now)();
  const checkHookRegistration = host.isHookRegistration ?? isHookRegistration;

  let hookClaimsByPid = new Map<number, HookClaimEntry[]>();
  let hookClaimsIndexedAt = 0;
  let hookClaimFiles = new Map<string, HookClaimFileEntry>();
  let hookClaimsIndexing: Promise<void> | null = null;

  async function hookClaimsForPid(pid: number): Promise<HookClaimEntry[]>;
  async function hookClaimsForPid(
    pid: number,
    opts: { fresh: true; registryDir?: string },
  ): Promise<HookClaimEntry[] | null>;
  async function hookClaimsForPid(
    pid: number,
    opts?: { fresh: true; registryDir?: string },
  ): Promise<HookClaimEntry[] | null> {
    if (opts?.fresh) {
      const claims: HookClaimEntry[] = [];
      const dir =
        opts.registryDir ?? path.join(host.configDir, "session-registry");
      let scanned = 0;
      try {
        for await (const file of await fs.promises.opendir(dir)) {
          if (++scanned > 50_000) return null;
          if (!file.name.endsWith(".json")) continue;
          const reg = JSON.parse(
            await fs.promises.readFile(path.join(dir, file.name), "utf8"),
          );
          if (!checkHookRegistration(reg)) continue;
          if (
            !Number.isInteger(reg.pid) ||
            reg.pid <= 1 ||
            !Number.isFinite(reg.ts)
          )
            return null;
          if (reg.pid === pid)
            claims.push({ sessionId: file.name.slice(0, -5), ts: reg.ts });
        }
        return claims;
      } catch (err) {
        host.log(
          `[IDENTITY] destructive claim read unavailable: ${String(err)}`,
        );
        return null;
      }
    }
    if (now() - hookClaimsIndexedAt >= HOOK_CLAIM_INDEX_TTL_MS) {
      hookClaimsIndexing ??= (async () => {
        const dir = path.join(host.configDir, "session-registry");
        const started = now();
        const next = await indexHookClaims(
          dir,
          hookClaimFiles,
          started,
          checkHookRegistration,
        );
        hookClaimFiles = next.files;
        hookClaimsByPid = next.byPid;
        hookClaimsIndexedAt = now();
        const took = hookClaimsIndexedAt - started;
        if (next.pruned > 0 || took > 5_000)
          host.log(
            `[IDENTITY] hook claim index: ${next.files.size} files, ${next.pruned} pruned, ${took}ms`,
          );
      })().finally(() => {
        hookClaimsIndexing = null;
      });
      if (hookClaimsIndexedAt === 0) await hookClaimsIndexing;
    }
    return hookClaimsByPid.get(pid) ?? [];
  }

  function describeProcessIdentity(
    pid: number,
    deps: ProcessIdentityDeps = {
      exec: (cmd) =>
        host.execCommand(cmd, { timeout: 3000, killSignal: "SIGKILL" }),
      claims: (p) => hookClaimsForPid(p),
      now,
      argvSessionId: host.argvSessionId,
      processStartSecFromEtime: host.processStartSecFromEtime,
    },
  ): Promise<ProcessIdentityResult> {
    return describeIdentity(pid, deps);
  }

  async function processDeclaredSession(pid: number): Promise<string | null> {
    return host.processDeclaredSessionId(await describeProcessIdentity(pid));
  }

  async function ttyOfPid(pid: number): Promise<string> {
    try {
      const { stdout } = await host.execCommand(
        `ps -o tty= -p ${pid} 2>/dev/null`,
        { timeout: 3000, killSignal: "SIGKILL" },
      );
      const tty = stdout.trim();
      return !tty || tty === "?" || tty === "??" ? "" : host.normalizeTty(tty);
    } catch {
      return "";
    }
  }

  async function rejectsForeignProcess(
    sessionId: string,
    pid: number,
    via: string,
    registeredAtSec?: number,
  ): Promise<boolean> {
    const identity = await describeProcessIdentity(pid);
    if (
      host.registrationPredatesProcess(
        registeredAtSec,
        identity.processStartSec,
      )
    ) {
      host.log(
        `[IDENTITY] pid=${pid} (${via}) started after session ${host.shortId(sessionId)} was bound to it — reused pid, not using it`,
      );
      return true;
    }
    const { verdict, declared, reason } = host.judgeProcessIdentity({
      sessionId,
      ...identity,
      staleLaunchToken: host.isStaleLaunchToken,
    });
    if (verdict !== "foreign") return false;
    host.log(
      reason === "stale-token"
        ? `[IDENTITY] pid=${pid} (${via}) is a superseded launch of ${host.shortId(sessionId)} — not using it`
        : `[IDENTITY] pid=${pid} (${via}) runs session ${host.shortId(declared!)}, not ${host.shortId(sessionId)} — not using it`,
    );
    return true;
  }

  function rememberDeadClaim(sessionId: string, claim: unknown): void {
    deadClaims.delete(sessionId);
    deadClaims.set(sessionId, claim);
    if (deadClaims.size > 1000) {
      const oldest = deadClaims.keys().next().value;
      if (oldest !== undefined) deadClaims.delete(oldest);
    }
  }

  function registryRegistrationFor(sessionId: string): unknown {
    const hit = registryProbeCache.get(sessionId);
    if (hit && now() - hit.at < REGISTRY_PROBE_TTL_MS) return hit.reg;
    let reg: unknown = null;
    try {
      reg = JSON.parse(
        fs.readFileSync(
          path.join(host.configDir, "session-registry", `${sessionId}.json`),
          "utf-8",
        ),
      );
    } catch {
      reg = null;
    }
    if (registryProbeCache.size > 1000) registryProbeCache.clear();
    registryProbeCache.set(sessionId, { at: now(), reg });
    return reg;
  }

  function dropSupersededProcessCacheEntry(sessionId: string): boolean {
    const cached = sessionProcessCache.get(sessionId);
    if (!cached) return false;
    const reg = registryRegistrationFor(sessionId);
    if (
      !host.registrySupersedesCachedPid(
        reg as {
          pid?: unknown;
          ts?: unknown;
          term?: unknown;
          src?: unknown;
        } | null,
        cached.pid,
        cached.filledAt,
      )
    )
      return false;
    host.log(
      `[IDENTITY] session ${host.shortId(sessionId)}: registry hook claim names pid ${(reg as { pid: number }).pid}, newer than cached fill — dropping stale cached pid ${cached.pid}`,
    );
    sessionProcessCache.delete(sessionId);
    return true;
  }

  function cacheSessionProcess(
    sessionId: string,
    info: SessionProcessInfo,
    tmuxTarget?: string,
  ): void {
    const prior = sessionProcessCache.get(sessionId);
    const termProgram =
      info.termProgram ??
      (prior?.pid === info.pid ? prior.termProgram : undefined) ??
      host.terminalProgramOf(info.pid);
    sessionProcessCache.set(sessionId, {
      pid: info.pid,
      tty: info.tty,
      tmuxTarget,
      termProgram,
      lastVerified: now(),
      filledAt: now(),
    });
    registryProbeCache.delete(sessionId);
    const tmuxName = tmuxTarget?.split(":")[0];
    if (tmuxName && registeredTmuxBySession.get(sessionId) !== tmuxName) {
      const pending = host.registerManagedSession(
        sessionId,
        info.pid,
        tmuxName,
      );
      if (pending) {
        if (registeredTmuxBySession.size > 2000)
          registeredTmuxBySession.clear();
        registeredTmuxBySession.set(sessionId, tmuxName);
        pending
          .then((res) => {
            if (
              res &&
              typeof res === "object" &&
              (res as { notOwner?: boolean }).notOwner &&
              registeredTmuxBySession.get(sessionId) === tmuxName
            ) {
              registeredTmuxBySession.delete(sessionId);
            }
          })
          .catch(() => {});
      }
    }
  }

  async function agentProcessVerdict(pid: number): Promise<boolean | null> {
    try {
      const { stdout } = await host.execCommand(
        `ps -o comm= -p ${pid} 2>/dev/null`,
        { timeout: 3000, killSignal: "SIGKILL" },
      );
      return host.isRecognizedAgentComm(stdout.trim());
    } catch {
      return isProcessRunning(pid) ? null : false;
    }
  }

  async function isAgentProcess(pid: number): Promise<boolean> {
    return (await agentProcessVerdict(pid)) === true;
  }

  async function cachedProcessGone(
    sessionId: string,
    cached: { pid: number; filledAt: number },
    label: string,
  ): Promise<boolean> {
    return (
      !isProcessRunning(cached.pid) ||
      (await agentProcessVerdict(cached.pid)) === false ||
      (await rejectsForeignProcess(
        sessionId,
        cached.pid,
        label,
        Math.floor(cached.filledAt / 1000),
      ))
    );
  }

  async function getCachedSessionProcess(
    sessionId: string,
  ): Promise<SessionProcessInfo | null> {
    if (dropSupersededProcessCacheEntry(sessionId)) return null;
    const cached = sessionProcessCache.get(sessionId);
    if (!cached) return null;
    if (now() - cached.lastVerified > PROCESS_CACHE_TTL_MS) {
      if (await cachedProcessGone(sessionId, cached, "cache")) {
        sessionProcessCache.delete(sessionId);
        return null;
      }
      cached.lastVerified = now();
    }
    if (!cached.tty) cached.tty = await ttyOfPid(cached.pid);
    return {
      pid: cached.pid,
      tty: cached.tty,
      sessionId,
      termProgram: cached.termProgram,
    };
  }

  async function validateProcessCache(): Promise<void> {
    for (const [sessionId, cached] of sessionProcessCache) {
      if (dropSupersededProcessCacheEntry(sessionId)) continue;
      if (await cachedProcessGone(sessionId, cached, "cache sweep")) {
        sessionProcessCache.delete(sessionId);
      }
    }
  }

  function forgetSession(sessionId: string): void {
    sessionProcessCache.delete(sessionId);
    registeredTmuxBySession.delete(sessionId);
    registryProbeCache.delete(sessionId);
  }

  function clear(): void {
    registryProbeCache.clear();
    registeredTmuxBySession.clear();
    deadClaims.clear();
    hookClaimsByPid.clear();
    hookClaimFiles.clear();
    hookClaimsIndexedAt = 0;
  }

  return {
    sessionProcessCache,
    hookClaimsForPid,
    describeProcessIdentity,
    processDeclaredSession,
    ttyOfPid,
    rejectsForeignProcess,
    rememberDeadClaim,
    getDeadClaim: (sessionId: string) => deadClaims.get(sessionId),
    registryRegistrationFor,
    dropSupersededProcessCacheEntry,
    cacheSessionProcess,
    getCachedSessionProcess,
    validateProcessCache,
    agentProcessVerdict,
    isAgentProcess,
    forgetSession,
    clear,
  };
}

export type SessionProcessCacheState = ReturnType<
  typeof makeSessionProcessCache
>;

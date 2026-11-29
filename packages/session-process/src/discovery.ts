import * as fs from "node:fs";
import * as path from "node:path";
import type { SessionProcessCacheState } from "./cache";
import {
  isHookRegistration,
  orphanedTmuxClientPids,
  processLookupAllowsCwdFallback,
  sessionProcessGrepToken,
} from "./identity";
import type { SessionProcessHost, SessionProcessInfo } from "./types";

const PS_SNAPSHOT_TTL_MS = 3_000;
const PS_SNAPSHOT_MAX_KEYS = 32;

export function makeSessionProcessDiscovery(
  host: SessionProcessHost,
  cache: SessionProcessCacheState,
) {
  const now = () => (host.now ?? Date.now)();
  const killProcess =
    host.killProcess ??
    ((pid: number, signal?: NodeJS.Signals) => process.kill(pid, signal));
  const checkHookRegistration = host.isHookRegistration ?? isHookRegistration;
  const psSnapshots = new Map<string, { ts: number; lines: string[] }>();
  const psSnapshotInflight = new Map<string, Promise<string[]>>();
  const findSessionProcessInflight = new Map<
    string,
    Promise<SessionProcessInfo | null>
  >();

  async function psSnapshotLines(args: string[]): Promise<string[]> {
    const key = args.join(" ");
    const cached = psSnapshots.get(key);
    if (cached && now() - cached.ts < PS_SNAPSHOT_TTL_MS) return cached.lines;
    const inflight = psSnapshotInflight.get(key);
    if (inflight) return inflight;
    const startedAt = now();
    const run = (async () => {
      try {
        const { stdout } = await host.execFile("ps", args, {
          timeout: 30_000,
          killSignal: "SIGKILL",
          maxBuffer: 64 * 1024 * 1024,
          env: host.safeEnv,
        });
        const lines = String(stdout)
          .split("\n")
          .filter((l) => l.trim() && !l.includes("codecast"));
        if (psSnapshots.size >= PS_SNAPSHOT_MAX_KEYS) {
          const oldest = psSnapshots.keys().next().value;
          if (oldest !== undefined) psSnapshots.delete(oldest);
        }
        psSnapshots.set(key, { ts: now(), lines });
        const took = now() - startedAt;
        if (took > 2_000)
          host.log(
            `[PS-SNAPSHOT] ps ${key} took ${took}ms (${lines.length} lines)`,
          );
        return lines;
      } finally {
        psSnapshotInflight.delete(key);
      }
    })();
    psSnapshotInflight.set(key, run);
    return run;
  }

  function psAuxLines(): Promise<string[]> {
    return psSnapshotLines(["aux"]);
  }

  async function psAuxGrep(pattern: string): Promise<string[]> {
    const re = new RegExp(pattern);
    return (await psAuxLines()).filter((l) => re.test(l));
  }

  async function reapOrphanedTmuxClients(): Promise<void> {
    const orphans = orphanedTmuxClientPids(
      await psSnapshotLines(["-axo", "pid=,ppid=,args="]),
    );
    const killed: string[] = [];
    for (const { pid, args } of orphans) {
      try {
        killProcess(pid, "SIGKILL");
        killed.push(`${pid} ${args.slice(0, 80)}`);
      } catch {}
    }
    if (killed.length > 0)
      host.log(
        `[TMUX-REAP] killed ${killed.length} orphaned tmux client(s): ${killed.join("; ")}`,
      );
  }

  async function findSessionProcessImpl(
    sessionId: string,
    agentType = "claude",
  ): Promise<SessionProcessInfo | null> {
    const cached = await cache.getCachedSessionProcess(sessionId);
    if (cached) {
      host.log(
        `Process cache hit for session ${host.shortId(sessionId)}: pid=${cached.pid}`,
      );
      return cached;
    }

    const binaryPattern = sessionProcessGrepToken(
      agentType,
      "claude",
      host.agentBinaryFor,
    );

    try {
      const codexResumeCandidates: Array<{ pid: number; tty: string }> = [];
      try {
        const registryFile = path.join(
          host.configDir,
          "session-registry",
          `${sessionId}.json`,
        );
        if (fs.existsSync(registryFile)) {
          const reg = JSON.parse(fs.readFileSync(registryFile, "utf-8"));
          const pid = reg.pid;
          const tty = host.normalizeTty(reg.tty);
          const termProgram = reg.term || undefined;
          if (
            host.isDaemonGuessForSubagent(
              reg,
              host.findSessionJsonlPath(sessionId),
            )
          ) {
            try {
              fs.unlinkSync(registryFile);
            } catch {}
          } else if (
            (
              await host.execCommand(`ps -o comm= -p ${pid} 2>/dev/null`)
            ).stdout.trim()
          ) {
            if (agentType === "codex") {
              host.log(
                `Ignoring registry candidate for codex session ${host.shortId(sessionId)} (pid=${pid})`,
              );
            } else if (
              await cache.rejectsForeignProcess(
                sessionId,
                pid,
                "registry",
                typeof reg.ts === "number" ? reg.ts : undefined,
              )
            ) {
              try {
                fs.unlinkSync(registryFile);
              } catch {}
            } else {
              const result = { pid, tty, sessionId, termProgram };
              cache.cacheSessionProcess(sessionId, result);
              host.log(
                `Found session ${host.shortId(sessionId)} via registry: pid=${pid}, tty=${tty}, term=${termProgram ?? "unknown"}`,
              );
              return result;
            }
          } else {
            cache.rememberDeadClaim(sessionId, reg);
            try {
              fs.unlinkSync(registryFile);
            } catch {}
          }
        }
      } catch {}

      try {
        const lines = await psAuxGrep(binaryPattern);
        const geminiCandidates: Array<{ pid: number; tty: string }> = [];
        for (const line of lines) {
          if (!line.trim()) continue;
          const isResume = host.isResumeInvocation(agentType, line);
          if (!isResume && agentType !== "gemini") continue;
          const parts = line.trim().split(/\s+/);
          if (parts.length < 7) continue;
          const pid = parseInt(parts[1]!, 10);
          const tty = parts[6]!;
          if (isNaN(pid) || tty === "?" || tty === "??") continue;
          const normalizedTty = host.normalizeTty(tty);
          if (line.includes(sessionId)) {
            if (agentType === "codex") {
              codexResumeCandidates.push({ pid, tty: normalizedTty });
              continue;
            }
            const termProgram = host.registeredTerminalFor(
              cache.registryRegistrationFor(sessionId),
              pid,
            );
            const result = {
              pid,
              tty: normalizedTty,
              sessionId,
              ...(termProgram ? { termProgram } : {}),
            };
            cache.cacheSessionProcess(sessionId, result);
            host.log(
              `Found session ${host.shortId(sessionId)} via resume process match: pid=${pid}${termProgram ? `, term=${termProgram}` : ""}`,
            );
            return result;
          }
          if (agentType === "gemini") {
            geminiCandidates.push({ pid, tty: normalizedTty });
          }
        }

        if (agentType === "gemini" && geminiCandidates.length > 0) {
          if (geminiCandidates.length === 1) {
            const only = geminiCandidates[0]!;
            const result = { pid: only.pid, tty: only.tty, sessionId };
            cache.cacheSessionProcess(sessionId, result);
            host.log(
              `Found Gemini session ${host.shortId(sessionId)} via single process candidate: pid=${only.pid}`,
            );
            return result;
          }

          let newest: { pid: number; tty: string; startedAt: number } | null =
            null;
          for (const c of geminiCandidates) {
            try {
              const { stdout: startOut } = await host.execCommand(
                `ps -o lstart= -p ${c.pid}`,
              );
              const startedAt = new Date(startOut.trim()).getTime();
              if (
                !isNaN(startedAt) &&
                (!newest || startedAt > newest.startedAt)
              ) {
                newest = { pid: c.pid, tty: c.tty, startedAt };
              }
            } catch {}
          }

          if (newest) {
            const result = { pid: newest.pid, tty: newest.tty, sessionId };
            cache.cacheSessionProcess(sessionId, result);
            host.log(
              `Found Gemini session ${host.shortId(sessionId)} via newest process heuristic: pid=${newest.pid}`,
            );
            return result;
          }

          const fallback = geminiCandidates[0]!;
          const result = { pid: fallback.pid, tty: fallback.tty, sessionId };
          cache.cacheSessionProcess(sessionId, result);
          host.log(
            `Found Gemini session ${host.shortId(sessionId)} via fallback process candidate: pid=${fallback.pid}`,
          );
          return result;
        }
      } catch {}

      if (agentType === "cursor") {
        const chat = await host
          .findCursorCliChat(host.homeDir(), sessionId)
          .catch(() => null);
        if (!chat) return null;
        for (const pid of await host.pidsWithFileOpen(
          path.join(chat.dir, "store.db"),
        )) {
          const tty = await cache.ttyOfPid(pid);
          if (!tty) continue;
          const tmuxTarget = await host
            .findTmuxPaneForTty(tty)
            .catch(() => null);
          const result = { pid, tty, sessionId };
          cache.cacheSessionProcess(sessionId, result, tmuxTarget || undefined);
          host.log(
            `Found cursor session ${host.shortId(sessionId)} via open chat store: pid=${pid}${tmuxTarget ? ` tmux=${tmuxTarget}` : ""}`,
          );
          return result;
        }
        return null;
      }

      if (agentType === "codex") {
        try {
          const stdout = (await psAuxGrep("codex")).join("\n");
          const lines = stdout.trim().split("\n");
          const candidates: Array<{
            pid: number;
            tty: string;
            tmuxTarget: string | null;
          }> = [];
          for (const line of lines) {
            if (!line.trim()) continue;
            const parts = line.trim().split(/\s+/);
            if (parts.length < 7) continue;
            const pid = parseInt(parts[1]!, 10);
            const tty = parts[6]!;
            if (isNaN(pid) || tty === "?" || tty === "??") continue;

            try {
              const { stdout: lsofOut } = await host.execCommand(
                `lsof -p ${pid} 2>/dev/null`,
              );
              if (!host.hasCodexSessionFileOpen(lsofOut, sessionId)) continue;
              const normalizedTty = host.normalizeTty(tty);
              let tmuxTarget: string | null = null;
              try {
                tmuxTarget = await host.findTmuxPaneForTty(normalizedTty);
              } catch {}
              candidates.push({ pid, tty: normalizedTty, tmuxTarget });
            } catch {}
          }

          if (candidates.length > 0) {
            const preferred = host.choosePreferredCodexCandidate(candidates);
            if (!preferred) return null;
            const result = {
              pid: preferred.pid,
              tty: preferred.tty,
              sessionId,
            };
            cache.cacheSessionProcess(
              sessionId,
              result,
              preferred.tmuxTarget || undefined,
            );
            if (preferred.tmuxTarget) {
              host.log(
                `Found codex session ${host.shortId(sessionId)} via lsof session file match (tmux): pid=${preferred.pid}`,
              );
            } else {
              host.log(
                `Found codex session ${host.shortId(sessionId)} via lsof session file match (non-tmux preferred): pid=${preferred.pid}`,
              );
            }
            return result;
          }

          if (codexResumeCandidates.length > 0) {
            const candidate = codexResumeCandidates[0]!;
            const result = {
              pid: candidate.pid,
              tty: candidate.tty,
              sessionId,
            };
            cache.cacheSessionProcess(sessionId, result);
            host.log(
              `Found codex session ${host.shortId(sessionId)} via resume process fallback: pid=${candidate.pid}`,
            );
            return result;
          }
        } catch {}
      }

      try {
        for (const tmuxName of await host.findTmuxSessionsById(sessionId)) {
          try {
            const { stdout: paneInfo } = await host.tmuxExec([
              "list-panes",
              "-t",
              tmuxName,
              "-F",
              "#{pane_tty} #{pane_pid}",
            ]);
            const paneLine = paneInfo.trim().split("\n")[0];
            if (paneLine) {
              const [paneTty, panePidStr] = paneLine.split(" ");
              const panePid = parseInt(panePidStr!, 10);
              if (!isNaN(panePid) && paneTty) {
                try {
                  const { stdout: childPs } = await host.execCommand(
                    `pgrep -P ${panePid} -f ${binaryPattern} 2>/dev/null`,
                  );
                  const childPid = parseInt(
                    childPs.trim().split("\n")[0]?.trim() ?? "",
                    10,
                  );
                  if (
                    !isNaN(childPid) &&
                    (await cache.rejectsForeignProcess(
                      sessionId,
                      childPid,
                      `tmux ${tmuxName}`,
                    ))
                  )
                    continue;
                  if (!isNaN(childPid)) {
                    const result = {
                      pid: childPid,
                      tty: host.normalizeTty(paneTty),
                      sessionId,
                    };
                    cache.cacheSessionProcess(
                      sessionId,
                      result,
                      `${tmuxName}:0.0`,
                    );
                    host.log(
                      `Found session ${host.shortId(sessionId)} via tmux session ${tmuxName}: pid=${childPid}`,
                    );
                    return result;
                  }
                  if (
                    (await cache.isAgentProcess(panePid)) &&
                    !(await cache.rejectsForeignProcess(
                      sessionId,
                      panePid,
                      `tmux ${tmuxName}`,
                    ))
                  ) {
                    const result = {
                      pid: panePid,
                      tty: host.normalizeTty(paneTty),
                      sessionId,
                    };
                    cache.cacheSessionProcess(
                      sessionId,
                      result,
                      `${tmuxName}:0.0`,
                    );
                    host.log(
                      `Found session ${host.shortId(sessionId)} via tmux session ${tmuxName}: pid=${panePid} (direct)`,
                    );
                    return result;
                  }
                  host.log(
                    `Tmux session ${tmuxName} has no active agent (shell pid=${panePid}), skipping`,
                  );
                } catch {}
              }
            }
          } catch {}
        }
      } catch {}

      const jsonlPath = processLookupAllowsCwdFallback(agentType)
        ? host.findSessionJsonlPath(sessionId)
        : null;
      if (jsonlPath) {
        const jsonlStat = fs.statSync(jsonlPath);
        const recentlyModified = now() - jsonlStat.mtimeMs < 60_000;

        if (recentlyModified) {
          const jsonlContent = host.readFileHeadLines(jsonlPath);
          const projectCwd =
            host.extractCwd(jsonlContent) ||
            (agentType === "codex" ? host.extractCodexCwd(jsonlContent) : null);

          if (projectCwd) {
            try {
              const psPattern = sessionProcessGrepToken(
                agentType,
                "/claude\\b|claude-code",
                host.agentBinaryFor,
              );
              const { candidates, unclaimed } = await host.cwdMatchCandidates(
                jsonlPath,
                projectCwd,
                {
                  psLines: () => psAuxGrep(psPattern),
                  cwds: (pids) => host.lsofCwds(pids),
                  claimedElsewhere: (pid) =>
                    [...cache.sessionProcessCache].some(
                      ([sid, info]) => sid !== sessionId && info.pid === pid,
                    ),
                },
              );

              if (unclaimed.length === 1) {
                const only = unclaimed[0]!;
                const result = {
                  pid: only.pid,
                  tty: only.tty,
                  sessionId,
                };
                cache.cacheSessionProcess(sessionId, result);
                host.log(
                  `Found session ${host.shortId(sessionId)} via CWD match: pid=${only.pid}, cwd=${projectCwd}`,
                );
                return result;
              } else if (unclaimed.length > 1) {
                const jsonlBirthMs = jsonlStat.birthtimeMs;
                let bestCandidate: { pid: number; tty: string } | null = null;
                let bestDelta = Infinity;

                for (const c of unclaimed) {
                  try {
                    const { stdout: etimeOut } = await host.execCommand(
                      `ps -o lstart= -p ${c.pid}`,
                    );
                    const processStart = new Date(etimeOut.trim()).getTime();
                    const delta = Math.abs(processStart - jsonlBirthMs);
                    if (delta < bestDelta) {
                      bestDelta = delta;
                      bestCandidate = c;
                    }
                  } catch {}
                }

                if (bestCandidate && bestDelta < 300_000) {
                  const result = {
                    pid: bestCandidate.pid,
                    tty: bestCandidate.tty,
                    sessionId,
                  };
                  cache.cacheSessionProcess(sessionId, result);
                  host.log(
                    `Found session ${host.shortId(sessionId)} via CWD+timing match: pid=${bestCandidate.pid}, delta=${Math.round(bestDelta / 1000)}s`,
                  );
                  return result;
                }
                host.log(
                  `CWD match found ${unclaimed.length} unclaimed candidates for ${host.shortId(sessionId)}, could not disambiguate`,
                );
              } else {
                host.log(
                  `CWD match found ${candidates.length} candidates for ${host.shortId(sessionId)} but all claimed by other sessions`,
                  "debug",
                );
              }
            } catch {}
          }
        }
      }

      return null;
    } catch (err) {
      host.log(
        `Error finding Claude session process: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  async function findSessionProcess(
    sessionId: string,
    agentType = "claude",
  ): Promise<SessionProcessInfo | null> {
    const key = `${sessionId}:${agentType}`;
    const inflight = findSessionProcessInflight.get(key);
    if (inflight) return inflight;

    const promise = findSessionProcessImpl(sessionId, agentType).then(
      async (result) => {
        if (
          result &&
          (await cache.rejectsForeignProcess(sessionId, result.pid, "lookup"))
        ) {
          cache.sessionProcessCache.delete(sessionId);
          return null;
        }
        if (result && !result.termProgram) {
          const cached = cache.sessionProcessCache.get(sessionId);
          result.termProgram =
            (cached?.pid === result.pid ? cached.termProgram : undefined) ??
            (await host.terminalProgramOnTty(result.pid));
          if (cached?.pid === result.pid)
            cached.termProgram = result.termProgram;
        }
        return result;
      },
    );
    findSessionProcessInflight.set(key, promise);
    return promise.finally(() => findSessionProcessInflight.delete(key));
  }

  function tryRegisterSessionProcess(
    sessionId: string,
    agentType: string,
  ): void {
    try {
      if (
        !host.hasManagedHeartbeat(sessionId) &&
        host.sessionRegistryProcessAlive(sessionId)
      ) {
        const cacheMap = host.readConversationCache();
        const conversationId = cacheMap[sessionId];
        if (conversationId) {
          host.ensureManagedHeartbeat(sessionId, "transcript");
        }
      }

      const registryDir = path.join(host.configDir, "session-registry");
      const registryFile = path.join(registryDir, `${sessionId}.json`);

      if (fs.existsSync(registryFile)) {
        const stat = fs.statSync(registryFile);
        if (now() - stat.mtimeMs < 300_000) return;
        try {
          const reg = JSON.parse(fs.readFileSync(registryFile, "utf-8"));
          if (
            checkHookRegistration(reg) &&
            typeof reg.pid === "number" &&
            (() => {
              try {
                process.kill(reg.pid, 0);
                return true;
              } catch {
                return false;
              }
            })()
          )
            return;
        } catch {}
      }

      findSessionProcess(sessionId, agentType)
        .then((result) => {
          if (!result) return;
          try {
            fs.mkdirSync(registryDir, { recursive: true });
            fs.writeFileSync(
              registryFile,
              JSON.stringify({
                pid: result.pid,
                tty: result.tty,
                ts: Math.floor(now() / 1000),
                src: "daemon",
              }),
            );
            host.log(
              `Opportunistically registered session ${sessionId.slice(0, 8)}: pid=${result.pid}, tty=${result.tty}`,
            );
          } catch {}
          const convCache = host.readConversationCache();
          const conversationId = convCache[sessionId];
          if (conversationId) {
            host
              .findTmuxPaneForTty(result.tty)
              .then((tmuxPane) => {
                const tmuxSessionName = tmuxPane?.split(":")[0];
                host
                  .registerManagedSession(
                    sessionId,
                    result.pid,
                    tmuxSessionName,
                    conversationId,
                  )
                  ?.catch(() => {});
              })
              .catch(() => {
                host
                  .registerManagedSession(
                    sessionId,
                    result.pid,
                    undefined,
                    conversationId,
                  )
                  ?.catch(() => {});
              });
            host.ensureManagedHeartbeat(sessionId, "transcript");
          }
        })
        .catch(() => {});
    } catch {}
  }

  function clear(): void {
    psSnapshots.clear();
    psSnapshotInflight.clear();
    findSessionProcessInflight.clear();
  }

  return {
    psSnapshotLines,
    reapOrphanedTmuxClients,
    findSessionProcess,
    tryRegisterSessionProcess,
    clear,
  };
}

export type SessionProcessDiscovery = ReturnType<
  typeof makeSessionProcessDiscovery
>;

import { isProcessRunning, type SessionProcessCacheState } from "./cache";
import type { SessionProcessHost } from "./types";

export function makeSessionProcessLiveness(
  host: SessionProcessHost,
  cache: SessionProcessCacheState,
) {
  async function agentInTree(
    rootPid: number,
    maxDepth = 4,
  ): Promise<number | "absent" | null> {
    const visited = new Set<number>();
    let unsure = false;
    async function scan(pids: number[], depth: number): Promise<number | null> {
      if (depth > maxDepth || pids.length === 0) return null;
      for (const pid of pids) {
        if (visited.has(pid)) continue;
        visited.add(pid);
        const verdict = await cache.agentProcessVerdict(pid);
        if (verdict === true) return pid;
        if (verdict === null) unsure = true;
      }
      for (const pid of pids) {
        let children: number[] = [];
        try {
          const { stdout } = await host.execCommand(`pgrep -P ${pid}`, {
            timeout: 3000,
            killSignal: "SIGKILL",
          });
          children = stdout.trim().split(/\s+/).filter(Boolean).map(Number);
        } catch (err) {
          if (
            (err as { code?: number; killed?: boolean }).code !== 1 ||
            (err as { killed?: boolean }).killed
          )
            unsure = true;
        }
        const found = await scan(children, depth + 1);
        if (found !== null) return found;
      }
      return null;
    }
    const found = await scan([rootPid], 0);
    return found ?? (unsure ? null : "absent");
  }

  async function findAgentPidInTree(
    rootPid: number,
    maxDepth = 4,
  ): Promise<number | null> {
    const found = await agentInTree(rootPid, maxDepth);
    return typeof found === "number" ? found : null;
  }

  async function tmuxAgentLiveness(
    tmuxSession: string,
    sessionId?: string,
  ): Promise<boolean | null> {
    if (!host.hasTmux()) return false;
    let panePid: number | "gone" | null;
    try {
      const { stdout } = await host.tmuxExec(
        ["list-panes", "-t", tmuxSession, "-F", "#{pane_pid}"],
        { timeout: 3000, killSignal: "SIGKILL" },
      );
      const pid = parseInt(stdout.trim(), 10);
      panePid = Number.isFinite(pid) ? pid : "gone";
    } catch (err) {
      panePid = host.isTmuxSessionMissingError(err) ? "gone" : null;
    }
    if (typeof panePid !== "number")
      return host.classifyTmuxLiveness({ panePid, agent: null, pane: null });

    const agent = await agentInTree(panePid);
    if (
      typeof agent === "number" &&
      sessionId &&
      (await cache.rejectsForeignProcess(
        sessionId,
        agent,
        `tmux ${tmuxSession}`,
      ))
    )
      return false;
    let pane: string | null = null;
    try {
      ({ stdout: pane } = await host.tmuxExec(
        ["capture-pane", "-p", "-J", "-t", tmuxSession, "-S", "-10"],
        { timeout: 3000, killSignal: "SIGKILL" },
      ));
    } catch {}
    const live = host.classifyTmuxLiveness({ panePid, agent, pane });
    if (live && sessionId && typeof agent === "number")
      cache.cacheSessionProcess(
        sessionId,
        { pid: agent, tty: "", sessionId },
        tmuxSession,
      );
    return live;
  }

  async function isTmuxAgentAlive(
    tmuxSession: string,
    sessionId?: string,
  ): Promise<boolean> {
    return (await tmuxAgentLiveness(tmuxSession, sessionId)) === true;
  }

  async function reconcileSessionLiveness(
    platform = host.platform,
  ): Promise<void> {
    if (platform !== "darwin" && platform !== "linux") return;
    if (host.isInWakeGrace()) return;

    const catalog = await host.listManagedSessions();
    if (!catalog || catalog.length === 0) return;

    const pending = catalog.filter(
      ({ session_id }) =>
        !cache.sessionProcessCache.has(session_id) &&
        !host.ownsCodexThread(session_id),
    );
    if (!pending.length) return;

    const paneByTmux = new Map<string, { pid: number; tty: string }>();
    if (host.hasTmux()) {
      try {
        const { stdout } = await host.tmuxExec(
          ["list-panes", "-a", "-F", "#{session_name} #{pane_pid} #{pane_tty}"],
          { timeout: 5000, killSignal: "SIGKILL" },
        );
        for (const line of stdout.trim().split("\n")) {
          const [name, pid, tty] = line.trim().split(/\s+/);
          const n = parseInt(pid ?? "", 10);
          if (name && !isNaN(n) && !paneByTmux.has(name))
            paneByTmux.set(name, {
              pid: n,
              tty: tty ? host.normalizeTty(tty) : "",
            });
        }
      } catch {}
    }

    let seeded = 0;
    const CONCURRENCY = 12;
    for (let i = 0; i < pending.length; i += CONCURRENCY) {
      const batch = pending.slice(i, i + CONCURRENCY);
      await Promise.all(
        batch.map(async (row) => {
          let agentPid: number | null = null;
          let tty = "";
          const pane = row.tmux_session
            ? paneByTmux.get(row.tmux_session)
            : undefined;
          if (pane !== undefined) {
            const found = await findAgentPidInTree(pane.pid);
            if (
              found !== null &&
              !(await cache.rejectsForeignProcess(
                row.session_id,
                found,
                `liveness tmux ${row.tmux_session}`,
              ))
            ) {
              agentPid = found;
              tty = pane.tty;
            }
          } else if (
            row.agent_pid &&
            isProcessRunning(row.agent_pid) &&
            (await cache.isAgentProcess(row.agent_pid))
          ) {
            const identity = await cache.describeProcessIdentity(row.agent_pid);
            if (
              host.judgeProcessIdentity({
                sessionId: row.session_id,
                ...identity,
              }).verdict === "owned"
            ) {
              agentPid = row.agent_pid;
              tty = await cache.ttyOfPid(row.agent_pid);
            }
          }
          if (agentPid !== null) {
            const termProgram = host.registeredTerminalFor(
              cache.registryRegistrationFor(row.session_id),
              agentPid,
            );
            cache.cacheSessionProcess(
              row.session_id,
              {
                pid: agentPid,
                tty,
                sessionId: row.session_id,
                ...(termProgram ? { termProgram } : {}),
              },
              pane !== undefined ? (row.tmux_session ?? undefined) : undefined,
            );
            seeded++;
          }
        }),
      );
    }

    if (seeded > 0)
      host.log(
        `[LIVENESS] Reconciled ${seeded} live session(s) into process cache`,
      );
  }

  return {
    findAgentPidInTree,
    tmuxAgentLiveness,
    isTmuxAgentAlive,
    reconcileSessionLiveness,
  };
}

export type SessionProcessLiveness = ReturnType<
  typeof makeSessionProcessLiveness
>;

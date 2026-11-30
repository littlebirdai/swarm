import fs from "node:fs";
import path from "node:path";
import type { ProcessOwnershipState, SessionProcessHost } from "./types";

type OwnershipObservation = {
  home: string;
  path: string;
  identity: string;
  ownership: ProcessOwnershipState;
};

const BORROWS_UNKNOWN_MEMO_MS = 5 * 60_000;

const ownershipFileIdentity = (stat: fs.Stats) =>
  `${stat.dev}:${stat.ino}:${stat.birthtimeMs}:${stat.ctimeMs}:${stat.size}`;

export function makeSessionProcessOwnership(host: SessionProcessHost) {
  const sessionOwnershipCache = new Map<string, OwnershipObservation>();
  const borrowsUnknownUntil = new Map<string, number>();

  let codexOwnershipScan:
    | {
        home: string;
        generation: number;
        pending: Promise<Map<string, string[]>>;
      }
    | undefined;

  let codexRolloutWalk:
    | { home: string; pending: Promise<Map<string, string[]>> }
    | undefined;

  function sessionProcessOwnership(
    sessionId: string,
    opts?: { staleOk?: boolean },
  ): ProcessOwnershipState {
    const own = host.ownership;
    const home = host.homeDir();
    if (
      !own ||
      own.sessionFileIndexHome() !== home ||
      !own.isSessionFileIndexReady()
    ) {
      return "unknown";
    }
    const rollout = own.getCodexRolloutPath(sessionId);
    if (!rollout) return "unknown";
    const memo = sessionOwnershipCache.get(sessionId);
    if (opts?.staleOk) {
      return memo?.home === home && memo.path === rollout
        ? memo.ownership
        : "unknown";
    }
    try {
      const before = fs.statSync(rollout);
      const meta = own.extractCodexSessionMetadata(
        own.readCodexSessionMetaHead(rollout),
      );
      if (
        !before.isFile() ||
        meta?.id !== sessionId ||
        ownershipFileIdentity(before) !==
          ownershipFileIdentity(fs.statSync(rollout))
      ) {
        return "unknown";
      }
      return own.classifyProcessOwnership(meta);
    } catch {
      return "unknown";
    }
  }

  async function freshCodexOwnershipFiles(): Promise<Map<string, string[]>> {
    const own = host.ownership;
    if (!own) throw new Error("Session ownership host unavailable");
    const home = host.homeDir();
    const generation = own.sessionFileIndexGeneration();
    if (
      codexOwnershipScan?.home === home &&
      codexOwnershipScan.generation === generation
    ) {
      return codexOwnershipScan.pending;
    }
    const pending = (async () => {
      const files = await own.walkCodexRollouts(home);
      if (
        home !== host.homeDir() ||
        generation !== own.sessionFileIndexGeneration() ||
        !own.isSessionFileIndexReady()
      ) {
        throw own.createScanCancelledError("ownership evidence changed");
      }
      return files;
    })();
    const entry = { home, generation, pending };
    codexOwnershipScan = entry;
    try {
      return await pending;
    } finally {
      if (codexOwnershipScan === entry) codexOwnershipScan = undefined;
    }
  }

  function codexRolloutsNow(home: string): Promise<Map<string, string[]>> {
    const own = host.ownership;
    if (!own)
      return Promise.reject(new Error("Session ownership host unavailable"));
    if (codexRolloutWalk?.home === home) return codexRolloutWalk.pending;
    const entry = { home, pending: own.walkCodexRollouts(home) };
    codexRolloutWalk = entry;
    void entry.pending
      .finally(() => {
        if (codexRolloutWalk === entry) codexRolloutWalk = undefined;
      })
      .catch(() => {});
    return entry.pending;
  }

  async function observeCodexOwnership(
    sessionId: string,
    rollout: string,
    home: string,
  ): Promise<ProcessOwnershipState> {
    const own = host.ownership;
    if (!own) return "unknown";
    const before = await fs.promises.stat(rollout);
    const meta = own.extractCodexSessionMetadata(
      await own.readCodexSessionMetaHeadAsync(rollout),
    );
    const after = await fs.promises.stat(rollout);
    if (
      home !== host.homeDir() ||
      !before.isFile() ||
      meta?.id !== sessionId ||
      ownershipFileIdentity(before) !== ownershipFileIdentity(after)
    ) {
      return "unknown";
    }
    const ownership = own.classifyProcessOwnership(meta);
    sessionOwnershipCache.set(sessionId, {
      home,
      path: rollout,
      identity: ownershipFileIdentity(after),
      ownership,
    });
    return ownership;
  }

  const codexRolloutRemembered = (sessionId: string, home: string): boolean =>
    Boolean(host.ownership?.hasCodexRolloutPath(sessionId)) ||
    sessionOwnershipCache.get(sessionId)?.home === home;

  async function acquireSessionProcessOwnership(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<ProcessOwnershipState> {
    const own = host.ownership;
    const home = host.homeDir();
    if (!own || !home || signal?.aborted) return "unknown";
    const known = own.findSessionFile(sessionId);
    if (
      known?.agentType === "claude" &&
      !known.path.split(path.sep).includes("subagents")
    ) {
      try {
        const rollouts = await codexRolloutsNow(home);
        if (signal?.aborted || home !== host.homeDir()) return "unknown";
        const paths = rollouts.get(sessionId);
        if (!paths) {
          return codexRolloutRemembered(sessionId, home) ? "unknown" : "owned";
        }
        if (paths.length !== 1) return "unknown";
        const ownership = await observeCodexOwnership(
          sessionId,
          paths[0]!,
          home,
        );
        return signal?.aborted ? "unknown" : ownership;
      } catch {
        return "unknown";
      }
    }
    await own.ensureSessionFileIndex();
    const generation = own.sessionFileIndexGeneration();
    const current = () =>
      !signal?.aborted &&
      home === host.homeDir() &&
      generation === own.sessionFileIndexGeneration() &&
      own.isSessionFileIndexReady();
    if (!current()) return "unknown";
    try {
      const paths = (await freshCodexOwnershipFiles()).get(sessionId);
      if (!current()) return "unknown";
      if (paths) {
        if (paths.length !== 1) return "unknown";
        const ownership = await observeCodexOwnership(
          sessionId,
          paths[0]!,
          home,
        );
        return current() ? ownership : "unknown";
      }
      if (codexRolloutRemembered(sessionId, home)) return "unknown";
      const file =
        own.getSessionFileEntry(sessionId) ??
        (await own.freshSessionObservation(sessionId, false));
      if (!file || file.agentType === "codex") return "unknown";
      await fs.promises.access(file.path, fs.constants.R_OK);
      const stat = await fs.promises.stat(file.path);
      if (!current() || !stat.isFile()) return "unknown";
      file.learn?.();
      return "owned";
    } catch {
      return "unknown";
    }
  }

  function sessionBorrowsProcess(sessionId: string): boolean {
    const key = `${host.homeDir()}:${sessionId}`;
    const until = borrowsUnknownUntil.get(key);
    if (until !== undefined && until > Date.now()) return false;
    const ownership = sessionProcessOwnership(sessionId, { staleOk: true });
    if (ownership === "unknown") {
      borrowsUnknownUntil.set(key, Date.now() + BORROWS_UNKNOWN_MEMO_MS);
    } else {
      borrowsUnknownUntil.delete(key);
    }
    return ownership === "borrowed";
  }

  async function classifySharedPidSessions(
    sessionIds: string[],
    signal?: AbortSignal,
  ): Promise<Set<string>> {
    if (signal?.aborted) {
      throw signal.reason ?? new Error("Operation aborted");
    }
    const own = host.ownership;
    if (!own) return new Set();
    await own.ensureSessionFileIndex();
    if (signal?.aborted) {
      throw signal.reason ?? new Error("Operation aborted");
    }
    const now = Date.now();
    const home = host.homeDir();
    const undecided = sessionIds.filter(
      (id) => !((borrowsUnknownUntil.get(`${home}:${id}`) ?? 0) > now),
    );
    await own.runBounded(
      undecided,
      4,
      async (id) => {
        if (signal?.aborted) return;
        const rollout =
          own.sessionFileIndexHome() === home
            ? own.getCodexRolloutPath(id)
            : undefined;
        if (!rollout) return;
        try {
          const stat = await fs.promises.stat(rollout);
          const memo = sessionOwnershipCache.get(id);
          if (
            memo?.home === home &&
            memo.path === rollout &&
            memo.identity === ownershipFileIdentity(stat)
          ) {
            return;
          }
          sessionOwnershipCache.delete(id);
          await observeCodexOwnership(id, rollout, home);
        } catch {
          sessionOwnershipCache.delete(id);
        }
      },
      "Ownership prime",
    );
    return new Set(sessionIds.filter(sessionBorrowsProcess));
  }

  async function hasCodexOwnershipRollout(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (signal?.aborted) {
      throw signal.reason ?? new Error("Operation aborted");
    }
    const rollouts = await freshCodexOwnershipFiles();
    if (signal?.aborted) {
      throw signal.reason ?? new Error("Operation aborted");
    }
    return rollouts.has(sessionId);
  }

  function clear(): void {
    sessionOwnershipCache.clear();
    borrowsUnknownUntil.clear();
  }

  return {
    sessionProcessOwnership,
    acquireSessionProcessOwnership,
    sessionBorrowsProcess,
    classifySharedPidSessions,
    hasCodexOwnershipRollout,
    clear,
  };
}

export type SessionProcessOwnershipState = ReturnType<
  typeof makeSessionProcessOwnership
>;

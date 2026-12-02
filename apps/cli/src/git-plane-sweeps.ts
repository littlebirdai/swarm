import * as path from "path";
import * as fs from "fs";
import { log } from "./daemon-log.js";
import {
  collectGitSweepTargets,
  wipSnapshotGivenUp,
  lastPushedWip,
} from "./wip-snapshots.js";
import {
  repoRootFor,
  type RepoPlaneState,
  GIT_PLANE_REPORT_CAP,
  sweepGitPlane,
} from "./gitPlane.js";
import { deviceId, deviceLabel } from "./remote/device.js";
import { ensureDeviceGitKey } from "./gitIdentity.js";
import {
  publishLocalRepos,
  publishWorktreeMirrors,
} from "./repo-mirror-publish.js";
import { GitActivityTailer } from "./gitActivity.js";
import { RecursiveWatcher } from "./recursiveWatcher.js";
import { repositoryKeyFor } from "./repoMirror.js";
import { execFileAsync as _execFileAsync } from "./proc.js";
import { daemonGitArgs } from "./daemon-git.js";
import { gitSweepHost } from "./git-sweep-host.js";

// Shared checkouts that opted in ([ship] level) follow their upstream in place,
// touching only files nobody changed (land/levelSweep.ts). The sweep keeps its
// own clock, armed at start: the session heartbeat's maintenance pass runs only
// while a session is registered, and a line host whose runs all wait at a hold
// has none, so line-4's checkout stayed behind a pushed commit for six hours
// (Nov 2) while its holds read their scripts from it.
let levelSweepInProgress = false;

export async function runLevelSweep(): Promise<void> {
  if (levelSweepInProgress) return;
  levelSweepInProgress = true;
  try {
    await sweepLevelCheckouts(gitSweepHost().currentHeartbeatSessions());
  } catch (e) {
    log(`[LEVEL] pass error: ${(e as Error)?.message ?? e}`);
  } finally {
    levelSweepInProgress = false;
  }
}

async function sweepLevelCheckouts(sessionIds: string[]): Promise<void> {
  const syncServiceRef = gitSweepHost().syncServiceRef();
  if (gitSweepHost().readConfig()?.level_checkouts_enabled === false) return;
  const roots = new Set<string>();
  for (const t of collectGitSweepTargets(sessionIds)) {
    const root = await repoRootFor(t.cwd);
    if (root) roots.add(root);
  }
  // A line checkout follows its upstream whether or not a session works in it:
  // its stations' scripts run there (the Wallet station's, Eval's proof tree).
  // With every hand in a worktree nothing else levelled it, and two Union hosts
  // stayed an hour behind a pushed pause on line Evals (Oct 30).
  const { readLineSlots } = await import("./lineSlots.js");
  for (const slot of readLineSlots(
    gitSweepHost().readConfig(),
    () => undefined,
  )) {
    const root = await repoRootFor(slot.root);
    if (root) roots.add(root);
  }
  if (!roots.size) return;
  const { sweepOne } = await import("./land/levelSweep.js");
  const { classifySendError } = await import("./land/levelConflicts.js");
  // A level conflict is briefed to the session that wrote the file (a raced
  // level at once, here; a held one by the checkout report once it has stuck),
  // as a machine wake: a person's message would clear its pinned state and
  // pull it into the inbox.
  const svc = syncServiceRef;
  const send =
    svc && gitSweepHost().getAuthToken()
      ? async (to: string, body: string, clientId: string) => {
          // A hung mutation would stall every checkout's sweep; the client id keeps the retry idempotent.
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<"failed">((resolve) => {
            timer = setTimeout(() => resolve("failed"), 10_000);
          });
          const sending = svc
            .sendMessageToSession(to, body, "scheduler", clientId)
            .then(
              (id) =>
                id
                  ? ("sent" as const)
                  : gitSweepHost().getAuthToken()
                    ? ("failed" as const)
                    : ("unreachable" as const),
              classifySendError,
            );
          try {
            return await Promise.race([sending, timeout]);
          } finally {
            clearTimeout(timer);
          }
        }
      : undefined;
  const outcomes: import("./land/levelSweep.js").LevelSweepOutcome[] = [];
  for (const root of roots) {
    const line = await sweepOne(root, { send }, outcomes).catch(
      (e) => `${root}: ${(e as Error)?.message ?? e}`,
    );
    // A refusal repeats every pass until someone moves the edit: say it when it changes, not every minute.
    if (line && line !== lastLevelLine.get(root)) log(`[LEVEL] ${line}`);
    lastLevelLine.set(root, line);
  }
  // Off the sweep's path: a checkout's first attribution reads up to two weeks of transcripts, and levels keep their minute.
  if (!checkoutReportInProgress) {
    checkoutReportInProgress = true;
    void reportCheckoutsAfterSweep(
      outcomes,
      send ?? (async () => "failed" as const),
    ).finally(() => {
      checkoutReportInProgress = false;
    });
  }
}

const lastLevelLine = new Map<string, string | null>();

let checkoutReportInProgress = false;

/** Each swept checkout's state to the server, on change only (land/checkoutReport.ts, packages/machines/src/checkouts.ts). */
async function reportCheckoutsAfterSweep(
  outcomes: import("./land/levelSweep.js").LevelSweepOutcome[],
  sendBrief: import("./land/levelConflicts.js").SendBrief,
): Promise<void> {
  const siteUrl = gitSweepHost().getSiteUrl();
  const token = gitSweepHost().getAuthToken();
  if (!siteUrl || !token || !outcomes.length) return;
  const { reportCheckouts } = await import("./land/checkoutReport.js");
  const { readLocalGitContext } = await import("./prCommand.js");
  const post = async (urlPath: string, body: Record<string, unknown>) => {
    const resp = await fetch(`${siteUrl}${urlPath}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_token: token, ...body }),
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok || data?.error)
      throw new Error(data?.error ?? `${urlPath} answered ${resp.status}`);
    return data;
  };
  await reportCheckouts(outcomes, {
    post,
    sendBrief,
    deviceId: deviceId(),
    repositoryOf: (root) => readLocalGitContext(root).repository ?? null,
    log,
  }).catch((e) =>
    log(`[LEVEL] checkout report: ${(e as Error)?.message ?? e}`),
  );
}

// ─── Git-plane health ──────────────────────────────────────────────────────
// Keeps every repo with live sessions anchored to a REAL origin (repairing
// transport-leftover origins like dead bundle paths), fetched on a cadence,
// and measured (ahead/behind), with the result riding the device heartbeat.
// Engine in gitPlane.ts; this is the fleet glue. When a repo's remote becomes
// usable again (origin repaired, failing fetch recovered), the wip-snapshot
// retirement latch for its checkouts is dropped so work sync resurrects
// without a daemon restart — the m1 failure mode (2026-08-02) where a dead
// bundle origin silently retired every session's snapshot pushes.

/** Latest sweep result, capped, for the next heartbeat to report. */
let latestGitPlane: RepoPlaneState[] | undefined;

export function gitPlaneHeartbeatPayload(): RepoPlaneState[] | undefined {
  return latestGitPlane?.slice(0, GIT_PLANE_REPORT_CAP);
}

export async function sweepGitPlaneFleet(sessionIds: string[]): Promise<void> {
  const syncServiceRef = gitSweepHost().syncServiceRef();
  if (!sessionIds.length || !syncServiceRef) return;
  const targets = collectGitSweepTargets(sessionIds);
  if (!targets.length) return;

  // Group by repo TOPLEVEL (not cwd): several checkout cwds — worktrees,
  // subdirectory sessions — can share one repo whose origin is the shared fact.
  const byRoot = new Map<
    string,
    { conversationIds: string[]; cwds: Set<string> }
  >();
  for (const t of targets) {
    const root = await repoRootFor(t.cwd);
    if (!root) continue;
    const group = byRoot.get(root) ?? { conversationIds: [], cwds: new Set() };
    if (!group.conversationIds.includes(t.conversationId))
      group.conversationIds.push(t.conversationId);
    group.cwds.add(t.cwd);
    byRoot.set(root, group);
  }
  if (!byRoot.size) return;

  const states = await sweepGitPlane(
    [...byRoot.entries()].map(([root, g]) => ({
      root,
      conversationIds: g.conversationIds,
    })),
    {
      resolveCanonical: async (conversationId) => {
        const info = await syncServiceRef!
          .getProjectInfo(conversationId)
          .catch(() => null);
        return info?.git_remote_url ?? undefined;
      },
      onRemoteUsable: (root) => {
        for (const cwd of byRoot.get(root)?.cwds ?? []) {
          if (wipSnapshotGivenUp.delete(cwd)) {
            log(`[GITPLANE] un-retired wip snapshots for ${cwd}`);
          }
          lastPushedWip.delete(cwd);
        }
      },
      mintDeviceKey: () => ensureDeviceGitKey(deviceLabel()),
      log,
    },
  );
  latestGitPlane = states;
  const bad = states.filter((s) => !s.origin_ok || s.fetch_ok === false);
  if (bad.length) {
    log(
      `[GITPLANE] ${states.length} repos, ${bad.length} unhealthy: ${bad.map((s) => `${path.basename(s.root)}(${!s.origin_ok ? "origin" : s.needs_access ? "needs-access" : "fetch"})`).join(", ")}`,
    );
  }

  const dirtyByCwd = await reportGitStates(targets, states).catch((e) => {
    log(`[GITPLANE] state report error: ${(e as Error)?.message ?? e}`);
    return new Map<string, boolean>();
  });
  await syncGitActivityTailers(byRoot).catch((e) =>
    log(`[GITACTIVITY] tailer sync error: ${(e as Error)?.message ?? e}`),
  );
  await publishLocalRepos([...byRoot.keys()]).catch((e) =>
    log(`[REPOMIRROR] pass error: ${(e as Error)?.message ?? e}`),
  );
  await publishWorktreeMirrors(
    targets.map((t) => ({ ...t, dirty: dirtyByCwd.get(t.cwd) })),
  ).catch((e) => log(`[WORKTREES] pass error: ${(e as Error)?.message ?? e}`));
}

// ─── Local git activity ───────────────────────────────────────────────────────
// Every live checkout's reflog is tailed (gitActivity.ts): a commit, checkout,
// merge, pull, rebase, reset, cherry-pick, revert or push appends a line the
// moment it happens, whoever ran it, and that line becomes a team activity
// event (convex gitActivity.recordLocal) with the session attached when one
// live session owns the checkout. A filesystem watcher on the log files gives
// the seconds-level reaction; the per-flush poll below is the fallback for a
// watcher that missed. Because the refs moved, the mirror publish runs right
// away instead of waiting for the next sweep.

const gitActivityTailers = new Map<string, GitActivityTailer>();

const gitActivityWatchers = new Map<
  string,
  { close: () => Promise<void> | void }
>();

const gitActivityPollTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** root -> live conversation ids, from the last git plane sweep. */
let liveRootSessions = new Map<string, string[]>();

/** Roots the server declined as private: not tailed again this lifetime. */
const gitActivityPrivate = new Set<string>();

async function syncGitActivityTailers(
  byRoot: Map<string, { conversationIds: string[] }>,
): Promise<void> {
  liveRootSessions = new Map(
    [...byRoot].map(([root, group]) => [root, group.conversationIds]),
  );
  for (const root of byRoot.keys()) {
    if (gitActivityTailers.has(root) || gitActivityPrivate.has(root)) continue;
    const tailer = new GitActivityTailer(root);
    if (!(await tailer.init().catch(() => false))) continue;
    gitActivityTailers.set(root, tailer);
    // One recursive watch per path, never one per log file: logs/refs/
    // remotes/origin holds a file per remote branch (550 on a busy repo),
    // and under bun on macOS each fs.watch rebuilds the process's FSEvents
    // stream under the lock the JS thread needs. A log FILE is watched
    // through its parent directory, filtered to its own name.
    try {
      const watchers: RecursiveWatcher[] = [];
      for (const target of tailer.watchPaths()) {
        // A remote log dir that does not exist yet (no fetch on this
        // checkout) is caught by the per-flush poll; the HEAD log is what
        // init required.
        let isFile: boolean;
        try {
          isFile = (await fs.promises.stat(target)).isFile();
        } catch {
          continue;
        }
        const watcher = new RecursiveWatcher({
          path: isFile ? path.dirname(target) : target,
          filter: isFile ? (rel) => rel === path.basename(target) : () => true,
          maxDepth: isFile ? 1 : 3,
          rescanIntervalMs: 60_000,
          callback: () => scheduleGitActivityPoll(root),
        });
        watcher.on("error", () => {});
        watcher.start();
        watchers.push(watcher);
      }
      gitActivityWatchers.set(root, {
        close: () => {
          for (const w of watchers) w.stop();
        },
      });
    } catch (e) {
      log(
        `[GITACTIVITY] no watcher for ${root}, polling only: ${(e as Error)?.message ?? e}`,
      );
    }
  }
  for (const root of [...gitActivityTailers.keys()]) {
    if (byRoot.has(root)) continue;
    dropGitActivityTailer(root);
  }
}

function dropGitActivityTailer(root: string): void {
  gitActivityTailers.delete(root);
  const watcher = gitActivityWatchers.get(root);
  gitActivityWatchers.delete(root);
  if (watcher) void Promise.resolve(watcher.close()).catch(() => {});
}

function scheduleGitActivityPoll(root: string): void {
  const pending = gitActivityPollTimers.get(root);
  if (pending) clearTimeout(pending);
  gitActivityPollTimers.set(
    root,
    setTimeout(() => {
      gitActivityPollTimers.delete(root);
      void pollGitActivity(root).catch((e) =>
        log(
          `[GITACTIVITY] poll error for ${root}: ${(e as Error)?.message ?? e}`,
        ),
      );
    }, 750),
  );
}

export async function pollGitActivity(onlyRoot?: string): Promise<void> {
  const syncServiceRef = gitSweepHost().syncServiceRef();
  if (!syncServiceRef) return;
  for (const root of onlyRoot ? [onlyRoot] : [...gitActivityTailers.keys()]) {
    const tailer = gitActivityTailers.get(root);
    if (!tailer) continue;
    const events = await tailer.poll().catch(() => []);
    if (!events.length) continue;
    const sessions = liveRootSessions.get(root) ?? [];
    const conversationId = sessions.length === 1 ? sessions[0] : undefined;
    const [origin, branch] = await Promise.all([
      gitOut(root, ["remote", "get-url", "origin"]),
      gitOut(root, ["rev-parse", "--abbrev-ref", "HEAD"]),
    ]);
    const payload = [];
    for (const event of events) {
      let commits_count: number | undefined;
      if (event.kind === "push" && !/^0+$/.test(event.old_sha)) {
        const count = await gitOut(root, [
          "rev-list",
          "--count",
          `${event.old_sha}..${event.new_sha}`,
        ]);
        if (count) commits_count = Number(count);
      }
      payload.push({
        ...event,
        conversation_id: conversationId,
        commits_count,
      });
    }
    const result = await syncServiceRef.recordGitActivity({
      root,
      repository: repositoryKeyFor(root, origin),
      remote_url: origin,
      branch: branch && branch !== "HEAD" ? branch : undefined,
      events: payload,
    });
    if (!result) continue;
    if (result.reason === "private") {
      gitActivityPrivate.add(root);
      dropGitActivityTailer(root);
      continue;
    }
    log(
      `[GITACTIVITY] ${path.basename(root)}: ${events.map((e) => e.kind).join(", ")}`,
    );
    if (events.some((e) => e.kind !== "checkout")) {
      await publishLocalRepos([root]).catch((e) =>
        log(
          `[REPOMIRROR] publish after activity failed: ${(e as Error)?.message ?? e}`,
        ),
      );
    }
  }
}

// ─── The session header's prompt line ─────────────────────────────────────────
// Each live session's checkout, as a shell prompt shows it: HEAD, branch,
// ahead/behind its upstream (from the sweep above, per repo), and whether the
// tree is dirty. Sent to conversations.updateGitState only when the tuple
// changed, so an idle session costs three cheap git reads per sweep and no
// write. Several sessions in one checkout share the reads' cost per cwd.

/** conversation id -> last reported state, to send only changes. */
const lastGitStateSent = new Map<string, string>();

/** Returns each cwd's dirtiness as read, so the worktree pass below does not read an occupied checkout again. */
async function reportGitStates(
  targets: Array<{ conversationId: string; cwd: string }>,
  states: RepoPlaneState[],
): Promise<Map<string, boolean>> {
  const syncServiceRef = gitSweepHost().syncServiceRef();
  const dirtyByCwd = new Map<string, boolean>();
  if (!syncServiceRef) return dirtyByCwd;
  const byRootState = new Map(states.map((s) => [s.root, s]));
  const perCwd = new Map<
    string,
    Promise<{
      head?: string;
      branch?: string;
      remote?: string;
      dirty: boolean;
    } | null>
  >();
  const readCwd = (cwd: string) => {
    let pending = perCwd.get(cwd);
    if (!pending) {
      pending = (async () => {
        const [head, branch, remote, status] = await Promise.all([
          gitOut(cwd, ["rev-parse", "HEAD"]),
          gitOut(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
          gitOut(cwd, ["remote", "get-url", "origin"]),
          gitOut(cwd, ["status", "--porcelain"]),
        ]);
        if (!head) return null;
        return {
          head,
          branch: branch && branch !== "HEAD" ? branch : undefined,
          remote,
          dirty: !!status,
        };
      })();
      perCwd.set(cwd, pending);
    }
    return pending;
  };
  for (const target of targets) {
    const read = await readCwd(target.cwd).catch(() => null);
    if (!read) continue;
    dirtyByCwd.set(target.cwd, read.dirty);
    const root = await repoRootFor(target.cwd);
    const plane = root ? byRootState.get(root) : undefined;
    const state = {
      git_commit_hash: read.head,
      git_branch: read.branch,
      git_remote_url: read.remote,
      git_ahead: plane?.ahead,
      git_behind: plane?.behind,
      git_dirty: read.dirty,
    };
    const key = JSON.stringify(state);
    if (lastGitStateSent.get(target.conversationId) === key) continue;
    const result = await syncServiceRef.updateGitState({
      conversation_id: target.conversationId,
      ...state,
    });
    if (result) lastGitStateSent.set(target.conversationId, key);
  }
  return dirtyByCwd;
}

/** One git value from a cwd, or undefined; never throws. */
async function gitOut(
  cwd: string,
  args: string[],
): Promise<string | undefined> {
  try {
    const { stdout } = await _execFileAsync(
      "git",
      daemonGitArgs(["-C", cwd, ...args]),
      {
        encoding: "utf-8",
        timeout: 15_000,
        maxBuffer: 1024 * 1024,
      },
    );
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

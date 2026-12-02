import * as fs from "fs";
import * as path from "path";
import { findSessionFile } from "./session-file-index.js";
import { readFileHeadLines } from "./transcript-file-head.js";
import { extractCodexCwd } from "./codexSessionMeta.js";
import { extractCwd } from "./parser.js";
import { type TurnSnapshot, createTurnSnapshot } from "./treeSnapshot.js";
import { log } from "./daemon-log.js";
import { hashPath } from "./hash.js";
import { repoRootFor } from "./gitPlane.js";
import {
  defaultRemote,
  knownValuesInPush,
  pushWipSnapshot,
} from "./wipSnapshot.js";
import { knownValueNames } from "./known-value-redaction.js";
import { gitEnvFor } from "./gitIdentity.js";
import { gitSweepHost } from "./git-sweep-host.js";

const WIP_SNAPSHOT_CONCURRENCY = 3;

// PUSHES per pass, not sessions per pass. Every eligible session is snapshotted
// every pass (local and cheap), and the tree hash gates the network — so steady
// state is ~0 pushes no matter how large the fleet. The herd only exists on the
// first pass after a restart, when the hash map is empty and everything looks
// new (observed: 44 pushes in one tick); this drains that backlog over a few
// passes. Capping SESSIONS instead was wrong and shipped-then-fixed here: with
// more sessions than the cap, each got a turn only every Nth pass, its cached
// hash was always stale, so every pass pushed a full batch and no snapshot was
// ever fresh.
// Approximate, not exact: the counter is checked inside a concurrent map, so up
// to CONCURRENCY-1 extra can slip through. That's fine — it bounds the herd, it
// isn't a quota. Measured drain on a 46-session machine: pushed=10/unchanged=0,
// then 9/10, 10/19, 10/29 as the hash cache fills — i.e. it converges to ~0
// pushes and stays silent until real work happens.
const WIP_SNAPSHOT_MAX_PUSHES_PER_PASS = 8;

/** checkout path -> the last snapshot we pushed (its tree and commit). Skips the
 * network when nothing changed. Keyed by CHECKOUT, not session: the tree belongs
 * to the repo, and keying it per session meant one agent's edit invalidated
 * every sibling's entry at once, so the throttle never engaged. The commit
 * bounds the known-value scan to what the next push adds. */
export const lastPushedWip = new Map<string, { tree: string; sha: string }>();

/** checkout path -> the files and secret names holding its push back, so the log says it once per change. */
const wipHeldBack = new Map<string, string>();

/** checkout path -> why we stopped trying. A repo the user can read but not push
 * (a cloned public repo, revoked access) never becomes pushable by waiting, so one
 * permanent failure retires it rather than failing every pass forever. */
export const wipSnapshotGivenUp = new Map<string, string>();

/** Round-robin cursor so every session gets a turn under MAX_PER_PASS. */
let wipSweepCursor = 0;

/** transcript path -> the cwd recorded in its head. A session's cwd is written
 * at session start and never changes, so this is extracted once per file
 * instead of re-reading 64KB per session per sweep (which, across a large
 * fleet, was one of the loop pins behind the "under load" badge). Only
 * successful extractions are cached: a just-created transcript whose head
 * doesn't carry the cwd yet gets re-read next pass. */
export const sessionCwdCache = new Map<string, string>();

/** Sessions with both a conversation id and a real local cwd — the common
 * ground of every git-side sweep (wip snapshots, git-plane health). */
export function collectGitSweepTargets(
  sessionIds: string[],
): Array<{ sessionId: string; conversationId: string; cwd: string }> {
  const cache = gitSweepHost().readConversationCache();
  const targets: Array<{
    sessionId: string;
    conversationId: string;
    cwd: string;
  }> = [];
  for (const sessionId of sessionIds) {
    const conversationId = cache[sessionId];
    if (!conversationId) continue;
    const file = findSessionFile(sessionId, { staleOk: true }); // bulk 5-min sweep
    if (!file) continue;
    let cwd = sessionCwdCache.get(file.path);
    if (!cwd) {
      try {
        const head = readFileHeadLines(file.path);
        cwd =
          file.agentType === "codex" ? extractCodexCwd(head) : extractCwd(head);
      } catch {}
      if (cwd) sessionCwdCache.set(file.path, cwd);
    }
    if (!cwd || !fs.existsSync(cwd)) continue;
    targets.push({ sessionId, conversationId, cwd });
  }
  return targets;
}

// ─── Turn snapshots ──────────────────────────────────────────────────────────
// A lead turn ended (the Stop hook). The transcript carries the edits the
// agent made through Edit and Write; the working tree also carries what a
// shell command, a formatter or a person did. So the daemon snapshots the
// checkout's tree at the turn's end (treeSnapshot.ts) and records which sha
// stands for the tree of which session at which turn (treeSnapshots.record).
//
// Cheap by construction, and measured (2026-10-06, this repo, 7,800 files):
// a persistent index per checkout makes a full pass a stat walk, 0.18 s at
// rest, against 1.8 s for the sweep's old from-scratch index and 170 s for
// the same under a load average of 250. On top of that:
//   - never on the hook path: the Stop hook returns at once; the snapshot
//     runs from a timer.
//   - one snapshot per checkout: turn ends that land within the window share
//     one pass, and every session in the group gets a row for the same sha.
//   - adaptive: a pass that took longer than TURN_SNAPSHOT_SLOW_MS parks turn
//     snapshots for that checkout for a while; the 5 min sweep still runs.
//   - the off switch the sweep honors (wip_snapshots_enabled) covers this too.
const TURN_SNAPSHOT_COALESCE_MS = 1_500;

const TURN_SNAPSHOT_SLOW_MS = 5_000;

const TURN_SNAPSHOT_BACKOFF_MS = 10 * 60_000;

const pendingTurnSnapshots = new Map<
  string,
  { timer: ReturnType<typeof setTimeout>; turns: Map<string, number> }
>();

const turnSnapshotParkedUntil = new Map<string, number>();

function noteSnapshotCost(root: string, snap: TurnSnapshot): void {
  if (snap.tookMs > TURN_SNAPSHOT_SLOW_MS) {
    turnSnapshotParkedUntil.set(root, Date.now() + TURN_SNAPSHOT_BACKOFF_MS);
    log(
      `[WIP] snapshot of ${path.basename(root)} took ${snap.tookMs}ms; turn snapshots parked for ${TURN_SNAPSHOT_BACKOFF_MS / 60_000} min`,
    );
  }
}

async function recordTreeSnapshot(
  root: string,
  snap: TurnSnapshot,
  sessions: Array<{ conversationId: string; turnCompletedAt?: number }>,
  source: "turn" | "sweep" | "prompt",
): Promise<void> {
  const syncServiceRef = gitSweepHost().syncServiceRef();
  if (!syncServiceRef || !sessions.length) return;
  const rows = sessions.map((s) => ({
    conversation_id: s.conversationId,
    sha: snap.sha,
    tree_sha: snap.tree,
    base_sha: snap.base,
    prev_sha: snap.prev,
    branch: snap.branch,
    depth: snap.depth,
    changed_paths: snap.changedPaths,
    changed_count: snap.changedCount,
    dirty: snap.dirty,
    checkout_key: hashPath(root),
    source,
    taken_at: snap.takenAt,
    turn_completed_at: s.turnCompletedAt,
    took_ms: snap.tookMs,
    shared_sessions: sessions.length - 1,
  }));
  const res = await syncServiceRef.recordTreeSnapshots(rows);
  if (!res)
    log(
      `[WIP] snapshot record failed for ${path.basename(root)} (${rows.length} rows)`,
    );
}

/** Queue a turn snapshot for the checkout this session runs in. Returns at once. */
export function requestTurnSnapshot(
  sessionId: string,
  turnCompletedAt: number,
): void {
  if (gitSweepHost().readConfig()?.wip_snapshots_enabled === false) return;
  const [target] = collectGitSweepTargets([sessionId]);
  if (!target) return;
  void (async () => {
    const root = (await repoRootFor(target.cwd)) ?? target.cwd;
    if (wipSnapshotGivenUp.has(root) && !fs.existsSync(path.join(root, ".git")))
      return;
    if ((turnSnapshotParkedUntil.get(root) ?? 0) > Date.now()) return;
    const pending = pendingTurnSnapshots.get(root);
    if (pending) {
      pending.turns.set(target.conversationId, turnCompletedAt);
      pending.timer.refresh();
      return;
    }
    const turns = new Map([[target.conversationId, turnCompletedAt]]);
    const timer = setTimeout(() => {
      pendingTurnSnapshots.delete(root);
      void takeTurnSnapshot(root, turns);
    }, TURN_SNAPSHOT_COALESCE_MS);
    pendingTurnSnapshots.set(root, { timer, turns });
  })().catch((e) =>
    log(`[WIP] turn snapshot request error: ${(e as Error)?.message ?? e}`),
  );
}

/**
 * A prompt was submitted: snapshot the tree now, before the agent starts, so
 * the turn's link starts at its message ("Rewind to here", rewindTree.ts).
 * Without it the link starts at the previous turn's end and holds whatever a
 * person changed in between. Immediate (no coalescing): the agent may write
 * within a second. Recorded even when the tree is unchanged, as the boundary.
 */
export function requestPromptSnapshot(sessionId: string): void {
  if (gitSweepHost().readConfig()?.wip_snapshots_enabled === false) return;
  const [target] = collectGitSweepTargets([sessionId]);
  if (!target) return;
  void (async () => {
    const root = (await repoRootFor(target.cwd)) ?? target.cwd;
    if ((turnSnapshotParkedUntil.get(root) ?? 0) > Date.now()) return;
    // A turn end still waiting out its coalescing window goes first: taken
    // after this prompt's snapshot, it would hold the next turn's writes.
    const pending = pendingTurnSnapshots.get(root);
    if (pending) {
      clearTimeout(pending.timer);
      pendingTurnSnapshots.delete(root);
      await takeTurnSnapshot(root, pending.turns);
    }
    const snap = await createTurnSnapshot(root);
    if (!snap) return;
    noteSnapshotCost(root, snap);
    await recordTreeSnapshot(
      root,
      snap,
      [{ conversationId: target.conversationId }],
      "prompt",
    );
  })().catch((e) =>
    log(`[WIP] prompt snapshot error: ${(e as Error)?.message ?? e}`),
  );
}

export async function takeTurnSnapshot(
  root: string,
  turns: Map<string, number>,
): Promise<void> {
  try {
    const snap = await createTurnSnapshot(root);
    if (!snap) return;
    noteSnapshotCost(root, snap);
    await recordTreeSnapshot(
      root,
      snap,
      [...turns.entries()].map(([conversationId, turnCompletedAt]) => ({
        conversationId,
        turnCompletedAt,
      })),
      "turn",
    );
    log(
      `[WIP] turn snapshot ${snap.sha.slice(0, 10)} of ${path.basename(root)}: ${snap.unchanged ? "unchanged" : `${snap.changedCount} paths`} in ${snap.tookMs}ms for ${turns.size} session(s)`,
    );
  } catch (e) {
    log(
      `[WIP] turn snapshot error for ${path.basename(root)}: ${(e as Error)?.message ?? e}`,
    );
  }
}

export async function sweepWipSnapshots(sessionIds: string[]): Promise<void> {
  if (!sessionIds.length) return;
  // Off switch, read fresh each pass so it takes effect without a restart. This
  // loop writes to the user's real git remotes, and this daemon runs from source
  // on dev machines where the watchdog reloads whatever is on disk within ~1min —
  // a side-effecting path like this needs a way to be inert that doesn't require
  // stopping the daemon (which would take every session's sync down with it).
  if (gitSweepHost().readConfig()?.wip_snapshots_enabled === false) return;
  // Retired checkouts (unpushable remote) are skipped; the git-plane sweep
  // un-retires them when it repairs the repo's origin or sees a fetch recover.
  const eligible = collectGitSweepTargets(sessionIds).filter(
    (t) => !wipSnapshotGivenUp.has(t.cwd),
  );
  if (!eligible.length) return;

  // Group by CHECKOUT, because that is what a snapshot actually describes. Many
  // sessions share one repo — on a busy machine ~50 sessions live in ~6 checkouts
  // — and per-session work was quadratic waste: N identical trees snapshotted, N
  // near-identical commits pushed to N refs. Worse, it defeated the tree-hash
  // throttle entirely: any agent touching a shared checkout invalidated every
  // sibling session's cache at once, so `unchanged` sat at 0 and every pass
  // pushed a full batch forever (observed live: pushed=10 unchanged=0 for hours).
  // That also made the freshness promise hollow — with a per-pass cap and a
  // 50-deep backlog a given repo's snapshot went HOURS stale, which is the whole
  // point of the feature. One snapshot per checkout, one push carrying every
  // sibling's refspec.
  //
  // Keyed by repo TOPLEVEL, sharing sweepGitPlaneFleet's notion of "same repo"
  // rather than inventing a second one: sessions whose cwd is a subdirectory of
  // the same checkout collapse together (they have one working tree, so they'd
  // otherwise be snapshotted once per subdirectory), while linked worktrees stay
  // separate because --show-toplevel returns the worktree root. Falls back to the
  // cwd when the root can't be read, which only loses the deduplication.
  const byRoot = new Map<string, typeof eligible>();
  for (const e of eligible) {
    const key = (await repoRootFor(e.cwd)) ?? e.cwd;
    const group = byRoot.get(key);
    if (group) group.push(e);
    else byRoot.set(key, [e]);
  }
  const repos = [...byRoot.entries()].map(([cwd, sessions]) => ({
    cwd,
    sessions,
  }));

  // Rotate the ORDER (not the membership): every repo is snapshotted every pass,
  // but when the push cap bites, priority rotates so no repo is starved.
  const targets = repos
    .slice(wipSweepCursor % repos.length)
    .concat(repos.slice(0, wipSweepCursor % repos.length));
  wipSweepCursor =
    (wipSweepCursor + WIP_SNAPSHOT_MAX_PUSHES_PER_PASS) % repos.length;

  let pushed = 0;
  let skipped = 0;
  let deferred = 0;
  await gitSweepHost().runBounded(
    targets,
    WIP_SNAPSHOT_CONCURRENCY,
    async (t) => {
      const label = path.basename(t.cwd);
      try {
        const remote = await defaultRemote(t.cwd);
        if (!remote) return; // no remote = nowhere to publish; the notice covers it
        // The chain tip (treeSnapshot.ts): the same persistent index the turn
        // snapshots use, so a pass costs a stat walk, not a rehash of every
        // file, and pushing the tip publishes every turn's tree behind it.
        const snap = await createTurnSnapshot(t.cwd);
        if (!snap) return;
        noteSnapshotCost(t.cwd, snap);
        if (!snap.unchanged)
          await recordTreeSnapshot(
            t.cwd,
            snap,
            t.sessions.map((s) => ({ conversationId: s.conversationId })),
            "sweep",
          );
        // Keyed by checkout: the tree belongs to the repo, not the session.
        const last = lastPushedWip.get(t.cwd);
        if (last?.tree === snap.tree) {
          skipped++;
          return; // tree unchanged since the last push — no network
        }
        if (pushed >= WIP_SNAPSHOT_MAX_PUSHES_PER_PASS) {
          // Cap reached: leave the hash unrecorded so the next pass retries this one
          // (the rotation above gives it priority).
          deferred++;
          return;
        }
        // A known secret value (a Vault value written to a file git does not
        // ignore) in anything this push uploads keeps the whole push here: the
        // hidden ref is readable by everyone who can fetch the repo and outlives
        // the file. Paths and secret names only, never a value.
        const leaks = await knownValuesInPush(
          t.cwd,
          snap.sha,
          last ? [snap.base, last.sha] : [snap.base],
          knownValueNames,
        );
        if (leaks.length) {
          const where = leaks
            .map(
              (l) =>
                `${l.path} (${l.names.map((n) => n || "unnamed").join(", ")})`,
            )
            .join(", ");
          if (wipHeldBack.get(t.cwd) !== where)
            log(
              `[WIP] not pushing ${label}: known secret values in ${where}. Move them to a gitignored file or the Vault; the snapshot chain keeps them until it restarts`,
            );
          wipHeldBack.set(t.cwd, where);
          return;
        }
        wipHeldBack.delete(t.cwd);
        const res = await pushWipSnapshot(t.cwd, {
          remote,
          conversationIds: t.sessions.map((s) => s.conversationId),
          sha: snap.sha,
          // Ride whichever identity the git-plane sweep proved works for this
          // repo (the device fallback key on access-granted remote machines).
          env: gitEnvFor((await repoRootFor(t.cwd)) ?? t.cwd),
        });
        if (res.ok) {
          lastPushedWip.set(t.cwd, { tree: snap.tree, sha: snap.sha });
          pushed++;
        } else if (res.permanent) {
          // Not pushable, and waiting won't change that — retire it (logged once)
          // rather than failing on every pass forever. Keyed by checkout, since
          // pushability is a property of the remote. The reorientation notice still
          // tells a moved agent only pushed work is present.
          wipSnapshotGivenUp.set(t.cwd, res.error ?? "push refused");
          log(
            `[WIP] giving up on ${label} (remote not pushable): ${res.error}`,
          );
        } else {
          log(`[WIP] push failed for ${label}: ${res.error}`);
        }
      } catch (e) {
        log(`[WIP] snapshot error for ${label}: ${(e as Error)?.message ?? e}`);
      }
    },
  );
  // Silent when nothing changed (the steady state), so the log stays meaningful.
  if (pushed || deferred) {
    log(
      `[WIP] snapshots pushed=${pushed} unchanged=${skipped}${deferred ? ` deferred=${deferred}` : ""} of ${targets.length} repos (${eligible.length} sessions)`,
    );
  }
}

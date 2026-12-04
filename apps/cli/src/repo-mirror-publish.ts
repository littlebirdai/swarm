import * as path from "path";
import { refsFingerprint, buildRepoMirror } from "./repoMirror.js";
import { deviceLabel, deviceId } from "./remote/device.js";
import { log } from "./daemon-log.js";
import {
  mainRootFor,
  workspaceStatesFor,
  buildWorktreeMirror,
  worktreeFingerprint,
} from "./worktreeMirror.js";
import { recordWorkspaceSession } from "./workspace/contract.js";
import { gitSweepHost } from "./git-sweep-host.js";

// ─── Publishing checkouts into the repository cache ──────────────────────────
// The fourth git-plane duty: every repo with live sessions publishes its
// branches, tags, first page of history, root tree and readme into the server's
// repository cache (repos.ingestLocal), so the repo pages work from this
// machine's checkout with no GitHub App at all. The server decides who may read
// it from the directory team mapping — the same rule that shares this path's
// sessions — and answers `private` for a path that shares nothing, which is
// remembered so a private checkout costs one call per daemon lifetime.
//
// A checkout is pushed again only when its refs move (refsFingerprint), or
// after REPO_MIRROR_MAX_AGE_MS so a row's freshness stamp never goes stale for
// good. Engine in repoMirror.ts.

const REPO_MIRROR_MAX_AGE_MS = 6 * 60 * 60_000;

/** root -> fingerprint and time of the last successful push. */
const repoMirrorPushed = new Map<string, { fingerprint: string; at: number }>();

/** Roots the server declined as private: not asked again this lifetime. */
const repoMirrorPrivate = new Set<string>();

export async function publishLocalRepos(roots: string[]): Promise<void> {
  const syncServiceRef = gitSweepHost().syncServiceRef();
  if (!syncServiceRef) return;
  const now = Date.now();
  for (const root of roots) {
    if (repoMirrorPrivate.has(root)) continue;
    const fingerprint = await refsFingerprint(root);
    const last = repoMirrorPushed.get(root);
    if (
      last &&
      last.fingerprint === fingerprint &&
      now - last.at < REPO_MIRROR_MAX_AGE_MS
    )
      continue;

    const mirror = await buildRepoMirror(root);
    if (!mirror) continue;
    // The mirror's commits name no session: a pull or fetch brings in commits
    // written elsewhere, newer than any publish. The reflog tailer
    // (pollGitActivity) attributes the commits this checkout made itself.
    const result = await syncServiceRef.ingestLocalRepo({
      root,
      repository: mirror.repository,
      remote_url: mirror.remote_url,
      device_label: deviceLabel(),
      default_branch: mirror.default_branch,
      head_sha: mirror.head_sha,
      rows: mirror.rows,
      commits: mirror.commits,
    });
    if (!result) continue;
    if (result.published) {
      repoMirrorPushed.set(root, { fingerprint, at: now });
      log(
        `[REPOMIRROR] published ${mirror.repository} from ${root}: ${result.rows} rows, ${result.commits_created} new commits`,
      );
    } else if (result.reason === "private") {
      repoMirrorPrivate.add(root);
      log(`[REPOMIRROR] ${root} shares no sessions with a team; not published`);
    } else {
      repoMirrorPushed.set(root, { fingerprint, at: now });
    }
  }
}

// ─── Publishing worktrees ────────────────────────────────────────────────────
// The fifth git-plane duty: each repository's worktrees, with the live sessions
// in each (worktreeMirror.ts). The sweep above groups by checkout toplevel,
// which inside a worktree is the worktree itself, so this pass regroups by the
// main checkout they all hang off and publishes one row per repository. It
// rides the same ingest and the same private-path memory as the mirror above.

/** main root -> fingerprint and time of the last published worktree row. */
const worktreesPushed = new Map<string, { fingerprint: string; at: number }>();

export async function publishWorktreeMirrors(
  targets: Array<{
    sessionId: string;
    conversationId: string;
    cwd: string;
    dirty?: boolean;
  }>,
): Promise<void> {
  const syncServiceRef = gitSweepHost().syncServiceRef();
  if (!syncServiceRef) return;
  const byMain = new Map<string, typeof targets>();
  for (const target of targets) {
    const main = await mainRootFor(target.cwd);
    if (main) byMain.set(main, [...(byMain.get(main) ?? []), target]);
  }
  const cache = gitSweepHost().readConversationCache();
  for (const [root, sessions] of byMain) {
    if (repoMirrorPrivate.has(root)) continue;
    // A session seen in a `swarm ws` worktree goes into that worktree's own
    // record, so the worktree still names it once the session has ended.
    for (const { stateRoot, state } of workspaceStatesFor(
      root,
      sessions.map((t) => t.cwd),
    )) {
      for (const t of sessions)
        if (t.cwd === state.path || t.cwd.startsWith(`${state.path}/`))
          recordWorkspaceSession(stateRoot, state.name, t.sessionId);
    }
    const mirror = await buildWorktreeMirror(root, {
      device_id: deviceId(),
      device_label: deviceLabel(),
      sessions,
      resolveSession: (id) => cache[id],
    });
    if (!mirror) {
      // Not "no worktrees": the main checkout is always listed. git refused or timed out, and the next sweep asks again.
      log(
        `[WORKTREES] ${path.basename(root)}: git did not list the worktrees; nothing published`,
      );
      continue;
    }
    const fingerprint = worktreeFingerprint(mirror);
    // Unchanged rows still go again at the mirror's max age: the server prunes a row nobody refreshed in a week.
    const last = worktreesPushed.get(root);
    if (
      last?.fingerprint === fingerprint &&
      Date.now() - last.at < REPO_MIRROR_MAX_AGE_MS
    )
      continue;
    const result = await syncServiceRef.ingestLocalRepo({
      root,
      device_label: deviceLabel(),
      ...mirror,
    });
    if (!result) continue;
    if (result.reason === "private") repoMirrorPrivate.add(root);
    else worktreesPushed.set(root, { fingerprint, at: Date.now() });
  }
}

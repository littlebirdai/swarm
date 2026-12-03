import * as path from "path";
import * as fs from "fs";
import type { SyncService } from "./syncService.js";
import type { Config } from "./config/types.js";
import { log } from "./daemon-log.js";
import { DAEMON_GIT_SHELL } from "./daemon-git.js";
import { worktreeOfPath } from "@codecast/machines/worktrees";
import { transcriptScopeRefusal, isTestArtifactPath } from "./syncScope.js";
import { sessionFileIndexStores } from "./session-file-index.js";
import { walkEntryBatches } from "./fsWalk.js";
import { extractCodexCwd } from "./codexSessionMeta.js";
import { readCodexSessionMetaHeadAsync } from "./transcriptWindow.js";
import { defaultConfigDir } from "./config/configDir.js";
import { resumeHost } from "./resume-host.js";

const CONFIG_DIR = defaultConfigDir();

// sessionId -> repair key (see projectPathRepairKey) the server last confirmed.
const PROJECT_PATH_REPAIRS_FILE = path.join(
  CONFIG_DIR,
  "project-path-repairs.json",
);

// The boot sweep used to send conversations:updateProjectPath for EVERY
// transcript under ~/.claude/projects on every daemon start — 2250 mutations
// on this machine, ~3/s for the first minutes after a restart, almost all of
// them no-ops (the row already had that path). That is exactly the window in
// which a restarted daemon should be delivering the user's queued messages, and
// on 2026-09-04 it landed inside a backend brownout where every extra write
// queued behind the ones that mattered. The server's answer is stable for a
// given (session, path, git root), so remember what it confirmed and send only
// what changed: a new transcript, a moved checkout, or a row the earlier boot
// never reached.
export function projectPathRepairKey(
  projectPath: string,
  gitRoot?: string,
  gitRemoteUrl?: string,
): string {
  return `${projectPath}\n${gitRoot ?? ""}\n${gitRemoteUrl ?? ""}`;
}

// Decide whether a transcript's path still needs to go to the server.
// `confirmed` is the previous boot's session -> key map; a matching key means
// the server already holds this exact path and git root for the session.
export function projectPathRepairNeeded(
  confirmed: Record<string, string>,
  sessionId: string,
  projectPath: string,
  gitRoot?: string,
  gitRemoteUrl?: string,
): { key: string; send: boolean } {
  const key = projectPathRepairKey(projectPath, gitRoot, gitRemoteUrl);
  return { key, send: confirmed[sessionId] !== key };
}

function readProjectPathRepairs(): Record<string, string> {
  try {
    const raw = JSON.parse(fs.readFileSync(PROJECT_PATH_REPAIRS_FILE, "utf-8"));
    return raw && typeof raw === "object"
      ? (raw as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

function persistProjectPathRepairs(map: Record<string, string>): void {
  try {
    const temp = `${PROJECT_PATH_REPAIRS_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(map));
    fs.renameSync(temp, PROJECT_PATH_REPAIRS_FILE);
  } catch {}
}

export async function repairProjectPaths(
  syncService: SyncService,
  config: Config,
): Promise<void> {
  const claudeProjectsDir = path.join(
    process.env.HOME || "",
    ".claude",
    "projects",
  );
  if (!fs.existsSync(claudeProjectsDir)) return;

  log("Checking for project paths that need repair...");
  const confirmed = readProjectPathRepairs();
  // Rebuilt from this boot's transcripts only, so entries for deleted
  // transcripts fall away instead of accumulating forever.
  const nextConfirmed: Record<string, string> = {};
  // Only sessions this daemon has a conversation for can be marked confirmed:
  // for an unknown session the server answers { updated: false } whether the
  // row is right or missing, and a row created later must still get swept.
  const knownConversations = resumeHost().readConversationCache();
  let skipped = 0;
  let sent = 0;

  const projectDirs = fs
    .readdirSync(claudeProjectsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  let repaired = 0;
  let checked = 0;

  // updateProjectPath only consumes the repo root, and the full getGitInfo
  // (status + both diffs, 8 subprocesses) per FILE starved the event loop for
  // minutes on a large ~/.claude/projects — the watchdog then killed the daemon
  // mid-boot as "wedged". One cheap subprocess per unique project path instead.
  // Async: git on a contended disk answered in 2s at boot (2026-09-02), and
  // this runs before the hook server listens.
  type RepoIdentity = { root?: string; remote?: string };
  const repoRootCache = new Map<string, RepoIdentity>();
  const gitOut = (cmd: string, cwd: string): Promise<string | undefined> =>
    resumeHost()
      .execAsync(`${DAEMON_GIT_SHELL} ${cmd}`, { cwd })
      .then(
        ({ stdout }) => stdout.trim() || undefined,
        () => undefined,
      );
  const resolveRepoRoot = async (
    projectPath: string,
  ): Promise<RepoIdentity> => {
    const cached = repoRootCache.get(projectPath);
    if (cached) return cached;
    // A torn-down worktree still names the checkout it hung off; asking git in
    // a folder that is gone answers nothing, so ask the checkout instead.
    const cwd = fs.existsSync(projectPath)
      ? projectPath
      : worktreeOfPath(projectPath)?.root;
    if (!cwd || !fs.existsSync(cwd)) {
      repoRootCache.set(projectPath, {});
      return {};
    }
    const commonDir = await gitOut(
      "rev-parse --path-format=absolute --git-common-dir",
      cwd,
    );
    const root = resumeHost().repoCheckoutRoot(
      commonDir,
      commonDir?.endsWith("/.git")
        ? undefined
        : await gitOut("rev-parse --show-toplevel", cwd),
    );
    const identity: RepoIdentity = root
      ? { root, remote: await gitOut("remote get-url origin", cwd) }
      : {};
    repoRootCache.set(projectPath, identity);
    return identity;
  };
  // One transcript, one send decision, shared by every store below.
  const repairOne = async (
    sessionId: string,
    projectPath: string,
  ): Promise<void> => {
    // A session the sync scope keeps out has no conversation to repair, and
    // the server must not learn its folder.
    if (transcriptScopeRefusal(projectPath, config)) return;
    checked++;
    const { root: gitRoot, remote } = await resolveRepoRoot(projectPath);
    const plan = projectPathRepairNeeded(
      confirmed,
      sessionId,
      projectPath,
      gitRoot,
      remote,
    );
    if (!plan.send) {
      skipped++;
      nextConfirmed[sessionId] = plan.key;
      return;
    }
    sent++;
    const result = await syncService.updateProjectPath(
      sessionId,
      projectPath,
      gitRoot,
      remote,
    );
    if (result && knownConversations[sessionId])
      nextConfirmed[sessionId] = plan.key;
    if (result?.updated) {
      repaired++;
      log(`Repaired path for ${sessionId.slice(0, 8)}: ${projectPath}`);
    }
  };

  for (const dir of projectDirs) {
    // Never repair a path the sync gates refuse: the dir belongs to a test run,
    // its tmpdir is usually already deleted, and the scan only logs ENOENT.
    if (isTestArtifactPath(dir)) continue;
    const dirPath = path.join(claudeProjectsDir, dir);
    const sessionFiles = fs
      .readdirSync(dirPath)
      .filter((f) => f.endsWith(".jsonl") && f !== "sessions-index.json");

    const decodedPath = resumeHost().decodeProjectDirName(dir);
    const resolvedDir =
      decodedPath &&
      decodedPath !== process.env.HOME &&
      fs.existsSync(decodedPath)
        ? decodedPath
        : null;
    // Learn this repo's local home so a fork recorded on another machine (different
    // absolute path, same basename) resolves here even if it lives off-convention.
    // (Never the bare $HOME — that's the fingerprint of a stray $HOME-fallback dir.)
    if (resolvedDir)
      resumeHost().recordProjectMapping(
        path.basename(resolvedDir),
        resolvedDir,
      );

    for (const file of sessionFiles) {
      // Let the event loop breathe between files: this sweep runs during boot,
      // and back-to-back synchronous transcript reads starve the heartbeat tick
      // the watchdog uses to tell alive from wedged.
      await new Promise((resolve) => setImmediate(resolve));
      const filePath = path.join(dirPath, file);
      const sessionId = resumeHost().resolveSessionId(filePath);

      try {
        // Trust the transcript's recorded cwd over the (lossy, copyable) folder
        // slug; a transcript resumed/copied into a foreign or $HOME dir would
        // otherwise re-clobber project_path to e.g. "/Users/m1" on every startup.
        const projectPath = resumeHost().resolveTranscriptProjectPath(
          filePath,
          dir,
        );
        if (!projectPath) continue;
        await repairOne(sessionId, projectPath);
      } catch {
        // Skip files we can't read or sessions that don't exist in Convex
      }
    }
  }

  // Codex rollouts were created without git info until 2026-09 (the create
  // path passed none), so every session in a codex worktree keys on its cwd.
  // The rollout head names the cwd; the same sweep stamps the checkout root.
  const codexStore = sessionFileIndexStores(process.env.HOME || "").find(
    (store) => store.agentType === "codex",
  );
  if (codexStore && fs.existsSync(codexStore.root)) {
    await walkEntryBatches(codexStore.root, codexStore.walk, async (files) => {
      for (const file of files) {
        const sessionId = codexStore.idOf(file);
        if (!sessionId) continue;
        try {
          await new Promise((resolve) => setImmediate(resolve));
          const projectPath = extractCodexCwd(
            await readCodexSessionMetaHeadAsync(file.path),
          );
          if (!projectPath) continue;
          await repairOne(sessionId, projectPath);
        } catch {
          // Unreadable rollout or a session the server does not know
        }
      }
    });
  }

  persistProjectPathRepairs(nextConfirmed);
  log(
    `Project path sweep: checked ${checked}, unchanged ${skipped}, sent ${sent}, repaired ${repaired}`,
  );
}

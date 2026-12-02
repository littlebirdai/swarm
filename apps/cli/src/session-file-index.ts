import {
  isWorkflowAgentTranscriptPath,
  CLAUDE_UUID_RE,
} from "./resumeCommand.js";
import * as fs from "fs";
import {
  walkEntryBatches,
  type WalkOptions,
  type WalkEntry,
  walkDirsSync,
} from "./fsWalk.js";
import type { SessionFileInfo } from "./daemon-commands/dependencies.js";
import type { AgentClientId } from "@codecast/agent-clients/agentClients";
import * as path from "path";
import { claudeProjectsDirs } from "./claudeConfigDirs.js";
import { TRAILING_UUID_JSONL_RE } from "./codexSessionMeta.js";
import { antigravitySessionIdFromPath } from "./antigravityPaths.js";
import { daemonWorkersEnabled } from "./workers/bridge.js";
import type { ScanJob, ScanRow } from "./workers/scanTypes.js";
import { collectScan } from "./workers/scanClient.js";
import { recentScan } from "./workers/scanJobs.js";
import { ScanCancelled } from "./scanBatch.js";
import {
  sessionExistsInOpencodeDb,
  opencodeDbPath,
} from "./opencodeStorage.js";

export function findSessionJsonlPath(sessionId: string): string | null {
  return findSessionFile(sessionId)?.path ?? null;
}

type WorkflowTranscriptIndex = {
  home: string;
  startedAt: number;
  builtAt: number;
  paths: Map<string, string>;
};
let workflowTranscriptIndex: WorkflowTranscriptIndex | null = null;
let workflowTranscriptRefresh: {
  home: string;
  promise: Promise<WorkflowTranscriptIndex>;
} | null = null;

// An id the index does not hold normally costs a fresh walk, because a workflow
// agent may have been born since. An ordinary transcript older than the walk
// rules that out: a workflow agent's id is new with its workflow transcript,
// and an ordinary transcript under that id only ever appears later (a mistaken
// standalone resume). So an id whose ordinary transcript predates a complete
// walk that found no workflow origin for it has none. Without this every
// resume of an ordinary session re-walked ~/.claude/projects, 12 minutes a walk
// at load 900 on 2026-10-06, with the whole fleet's revives queued behind it.
function ordinaryTranscriptPredates(
  index: WorkflowTranscriptIndex,
  sessionId: string,
): boolean {
  if (index.paths.has(sessionId)) return false;
  // Read off the session-file index as it stands: this check must never start a walk of its own.
  const file =
    sessionFileIndexHome === index.home
      ? sessionFileIndex?.get(sessionId)
      : undefined;
  if (
    !file ||
    file.agentType !== "claude" ||
    isWorkflowAgentTranscriptPath(file.path)
  )
    return false;
  try {
    const born = fs.statSync(file.path).birthtimeMs;
    return born > 0 && born < index.startedAt;
  } catch {
    return false;
  }
}

export async function workflowAgentTranscriptPathFor(
  sessionId: string,
): Promise<string | null> {
  const home = process.env.HOME || "";
  if (
    workflowTranscriptIndex?.home === home &&
    workflowTranscriptIndex.paths.has(sessionId) &&
    Date.now() - workflowTranscriptIndex.builtAt <=
      SESSION_FILE_INDEX_MISS_REBUILD_MS
  ) {
    return workflowTranscriptIndex.paths.get(sessionId)!;
  }
  if (
    workflowTranscriptIndex?.home === home &&
    ordinaryTranscriptPredates(workflowTranscriptIndex, sessionId)
  )
    return null;
  if (!workflowTranscriptRefresh || workflowTranscriptRefresh.home !== home) {
    workflowTranscriptRefresh = {
      home,
      promise: (async () => {
        const startedAt = Date.now();
        const paths = new Map<string, string>();
        for (const store of sessionFileIndexStores(home).filter(
          (store) => store.agentType === "claude",
        )) {
          await walkEntryBatches(
            store.root,
            { ...store.walk, requireComplete: true },
            (files) => {
              for (const file of files) {
                const id = store.idOf(file);
                if (
                  id &&
                  isWorkflowAgentTranscriptPath(file.path) &&
                  !paths.has(id)
                )
                  paths.set(id, file.path);
              }
            },
          );
        }
        return { home, startedAt, builtAt: Date.now(), paths };
      })(),
    };
  }
  const refresh = workflowTranscriptRefresh;
  try {
    const index = await refresh.promise;
    if (home !== (process.env.HOME || ""))
      throw new Error(
        "Transcript home changed; deferring workflow-agent recovery check",
      );
    if (workflowTranscriptRefresh === refresh) workflowTranscriptIndex = index;
    return index.paths.get(sessionId) ?? null;
  } finally {
    if (workflowTranscriptRefresh === refresh) workflowTranscriptRefresh = null;
  }
}

// findSessionFile used to walk every transcript store per CALL — ~75 project
// dirs plus their subdirs (~1500 readdirs) for a claude lookup, a full
// recursive ~/.codex/sessions walk for codex, and so on. A single miss cost
// ~350ms of sync FS on the event loop, and the heartbeat maintenance pass
// calls it once per due session — with a 700+ session fleet that alone pinned
// the loop 5-20s per tick and lit the "daemon under load" badge. So the walk
// runs ONCE, enumerating every store into sessionId -> file, and lookups are
// map hits validated by a single existsSync.
//
// Freshness: a hit is stat-validated before it is returned, so deletions never
// go stale. An UNSEEN id missing from the index triggers one rebuild (throttled
// to the miss-rebuild window), so a transcript written moments ago — a new
// session, a repair — is found within ~2s. An id already confirmed absent from
// the CURRENT build is remembered and answers null without another walk, so
// chronic misses (sessions with no local file, re-queried by every maintenance
// tick) cost one map hit, not one walk per tick. The TTL only bounds how long a
// lower-priority path can keep answering after a higher-priority twin appears
// (the repair-ladder copy case) — rare and non-urgent, so it is generous.
//
// Insertion order per store mirrors the old probe order exactly (claude's
// project-dir readdir order with top-level files before subagent layouts), and
// stores are merged claude-first, so a session id present in two places keeps
// resolving to the same file the walk would have returned.
const SESSION_FILE_INDEX_TTL_MS = 5 * 60_000;
const SESSION_FILE_INDEX_MISS_REBUILD_MS = 2_000;
export let sessionFileIndex: Map<string, SessionFileInfo> | null = null;
// The codex store's OWN view, from the same walk. sessionProcessOwnership must
// never let a claude-shaped mirror of a codex session answer for the rollout
// (the SIGKILL-the-parent hole), so it needs a lookup the claude stores can't
// shadow — this map is built exclusively from ~/.codex/sessions.
export let codexRolloutIndex: Map<string, string> | null = null;
let sessionFileIndexBuiltAt = 0;
// Ids confirmed absent from the CURRENT index build (cleared on rebuild),
// tracked per map since an id can be present in one store and not the other.
const sessionFileKnownMisses = new Set<string>();
const codexRolloutKnownMisses = new Set<string>();
// The HOME the index was walked under. Tests swap HOME to a temp dir per case;
// an index carried across that swap would answer from the wrong tree.
export let sessionFileIndexHome = "";

// Ids that missed and are waiting for a fresh build to confirm or refute
// them: id -> when they first missed. Survives installs on purpose (it is
// what turns a pending miss into a confirmed one).
const sessionFilePendingMisses = new Map<string, number>();

export function resetSessionFileIndex(): void {
  if (!sessionFileIndexRefresh) sessionFileIndexGeneration++;
  sessionFileIndexReady = false;
  sessionFileIndexCompleteHome = null;
  recentSessionScans.clear();
  sessionFileIndex = null;
  codexRolloutIndex = null;
  workflowTranscriptIndex = null;
  workflowTranscriptRefresh = null;
  sessionFileIndexBuiltAt = 0;
  sessionFileKnownMisses.clear();
  codexRolloutKnownMisses.clear();
  sessionFilePendingMisses.clear();
}

/** Test hook: make the index look `ms` old so the miss path treats it as stale. */
export function ageSessionFileIndexForTests(ms: number): void {
  sessionFileIndexBuiltAt -= ms;
  if (workflowTranscriptIndex) workflowTranscriptIndex.builtAt -= ms;
}

function indexSessionFile(
  index: Map<string, SessionFileInfo>,
  sessionId: string,
  filePath: string,
  agentType: AgentClientId,
): void {
  // First wins: enumeration follows the old probe order, so an earlier entry is
  // the one the per-call walk would have returned.
  if (!index.has(sessionId))
    index.set(sessionId, { path: filePath, agentType });
}

// One transcript store per client: where it lives, how deep to look, and how
// a file's path names its session. Both index builders below walk exactly
// these, so the sync cold build and the async refresh cannot drift apart.
// Enumeration order per store mirrors the old per-call probe order (a
// directory's own files before its subdirectories, so a top-level
// <sessionId>.jsonl wins over a nested twin), and stores are merged
// claude-first.
type IndexStore = {
  root: string;
  agentType: AgentClientId;
  walk: WalkOptions;
  idOf: (f: WalkEntry) => string | null;
};
const segs = (rel: string) => rel.split(path.sep);
export function sessionFileIndexStores(home: string): IndexStore[] {
  return [
    // Claude: <project>/<id>.jsonl, <project>/<session>/<id>.jsonl, its
    // subagents/, and subagents/workflows/<run>/ — never tool-results etc.
    // One store per config dir (claudeConfigDirs.ts), ~/.claude first so its
    // copy of a session wins over a copy in another config dir.
    ...claudeProjectsDirs(home).map((root): IndexStore => ({
      root,
      agentType: "claude",
      walk: {
        maxDepth: 6,
        policy: { dirs: "claudeIndex", files: "claudeIndex" },
        dirFilter: (rel) => {
          const d = segs(rel);
          return (
            d.length <= 2 ||
            (d.length === 3 && d[2] === "subagents") ||
            (d.length === 4 && d[3] === "workflows") ||
            d.length === 5
          );
        },
        fileFilter: (rel) => rel.endsWith(".jsonl") && segs(rel).length !== 5,
      },
      idOf: (f) => f.name.slice(0, -6),
    })),
    // Codex: ~/.codex/sessions/YYYY/MM/DD/<name>-<ts>-<sessionId>.jsonl, recursive.
    {
      root: path.join(home, ".codex", "sessions"),
      agentType: "codex",
      walk: { policy: {} },
      idOf: (f) => TRAILING_UUID_JSONL_RE.exec(f.name)?.[1] ?? null,
    },
    // Gemini: ~/.gemini/tmp/<hash>/chats/<sessionId>.json
    {
      root: path.join(home, ".gemini", "tmp"),
      agentType: "gemini",
      walk: {
        policy: { dirs: "gemini", files: "geminiIndex" },
        maxDepth: 3,
        dirFilter: (rel) => {
          const d = segs(rel);
          return d.length === 1 || d[1] === "chats";
        },
        fileFilter: (rel) => rel.endsWith(".json") && segs(rel).length === 3,
      },
      idOf: (f) => f.name.slice(0, -5),
    },
    // pi: ~/.pi/agent/sessions/<cwd-slug>/<ISO-ts>_<sessionId>.jsonl
    {
      root: path.join(home, ".pi", "agent", "sessions"),
      agentType: "pi",
      walk: {
        policy: { files: "piIndex" },
        maxDepth: 2,
        fileFilter: (rel) => segs(rel).length === 2,
      },
      idOf: (f) => TRAILING_UUID_JSONL_RE.exec(f.name)?.[1] ?? null,
    },
    // grok: ~/.grok/sessions/<url-encoded-cwd>/<sessionId>/updates.jsonl — the
    // session DIRECTORY is named by the id.
    {
      root: path.join(home, ".grok", "sessions"),
      agentType: "grok",
      walk: {
        policy: { files: "grokIndex" },
        maxDepth: 3,
        fileFilter: (rel) =>
          segs(rel).length === 3 && path.basename(rel) === "updates.jsonl",
      },
      idOf: (f) => segs(f.rel)[1],
    },
    // muse: ~/.local/share/muse/sessions/YYYY/MM/DD/<sessionId>/session.jsonl —
    // the session DIRECTORY is named by the id (same shape as grok). The full
    // date-sharded shape is validated (not just the parent dir name) so a
    // uuid-named dir anywhere else — the .msp-view-v1 view-index tree, a
    // subagent/ nest, a crafted path — never indexes as a session.
    {
      root: path.join(home, ".local", "share", "muse", "sessions"),
      agentType: "muse",
      walk: {
        policy: { files: "museWatch" },
        maxDepth: 5,
        dirFilter: (rel) => !segs(rel).some((s) => s.startsWith(".")),
        fileFilter: (rel) => {
          const d = segs(rel);
          return (
            d.length === 5 &&
            d[4] === "session.jsonl" &&
            /^\d{4}$/.test(d[0]) &&
            /^\d{2}$/.test(d[1]) &&
            /^\d{2}$/.test(d[2]) &&
            CLAUDE_UUID_RE.test(d[3])
          );
        },
      },
      idOf: (f) => segs(f.rel)[3] ?? null,
    },
    // antigravity: ~/.gemini/antigravity-cli/brain/<sessionId>/.system_generated/
    // logs/transcript_full.jsonl — the conversation DIRECTORY is named by the id.
    {
      root: path.join(home, ".gemini", "antigravity-cli", "brain"),
      agentType: "antigravity",
      walk: {
        policy: { dirs: "antigravityWatch", files: "antigravityWatch" },
        maxDepth: 4,
        dirFilter: (rel) => {
          const d = segs(rel);
          return (
            CLAUDE_UUID_RE.test(d[0]) &&
            (d.length === 1 ||
              (d[1] === ".system_generated" &&
                (d.length === 2 || (d.length === 3 && d[2] === "logs"))))
          );
        },
        fileFilter: (rel) =>
          antigravitySessionIdFromPath(
            path.join(home, ".gemini", "antigravity-cli", "brain", rel),
          ) !== null,
      },
      idOf: (f) => antigravitySessionIdFromPath(f.path),
    },
  ];
}

type SessionFileIndexBuild = {
  index: Map<string, SessionFileInfo>;
  codexRollouts: Map<string, string>;
};
function recordIndexFiles(
  build: SessionFileIndexBuild,
  store: IndexStore,
  files: WalkEntry[],
): void {
  for (const f of files) {
    const id = store.idOf(f);
    if (!id) continue;
    indexSessionFile(build.index, id, f.path, store.agentType);
    // The codex store's own view: first found wins, as the old recursive walk did.
    if (store.agentType === "codex" && !build.codexRollouts.has(id))
      build.codexRollouts.set(id, f.path);
  }
}

// Synchronous: for a lookup that cannot wait (no index yet, or HOME changed
// under a test). readdir only, ~4ms warm; never the periodic path.
function buildSessionFileIndex(home: string): SessionFileIndexBuild {
  const build: SessionFileIndexBuild = {
    index: new Map(),
    codexRollouts: new Map(),
  };
  for (const store of sessionFileIndexStores(home)) {
    walkDirsSync(store.root, store.walk, (files) =>
      recordIndexFiles(build, store, files),
    );
  }
  return build;
}

async function buildSessionFileIndexAsync(
  home: string,
  signal?: AbortSignal,
  observe?: (store: IndexStore, files: WalkEntry[]) => void,
): Promise<SessionFileIndexBuild> {
  const build: SessionFileIndexBuild = {
    index: new Map(),
    codexRollouts: new Map(),
  };
  for (const store of sessionFileIndexStores(home)) {
    await walkEntryBatches(
      store.root,
      { ...store.walk, signal, requireComplete: true },
      (files) => {
        recordIndexFiles(build, store, files);
        observe?.(store, files);
      },
    );
  }
  return build;
}

// A build knows only the files that existed when its walk read their
// directory, and under load a walk runs for minutes. So a build is stamped
// with the time its walk STARTED (a miss is confirmed only by a walk that
// began after it), and installing it keeps every entry the live map learned
// that the walk could not have seen: a transcript the watcher or the recent
// probe found while the walk ran. Replacing the map outright dropped those,
// and a fresh session's settles then read "no transcript" and answered idle
// over its open background work (ct-59925, 2026-10-14).
function installSessionFileIndex(
  home: string,
  built: SessionFileIndexBuild,
  ready = true,
  startedAt = Date.now(),
): void {
  if (sessionFileIndexHome === home) {
    keepLearnedEntries(sessionFileIndex, built.index, (e) => e.path);
    keepLearnedEntries(codexRolloutIndex, built.codexRollouts, (p) => p);
  }
  sessionFileIndexReady = ready;
  sessionFileIndexCompleteHome = ready ? home : null;
  sessionFileIndexHome = home;
  sessionFileIndex = built.index;
  codexRolloutIndex = built.codexRollouts;
  sessionFileIndexBuiltAt = startedAt;
  sessionFileKnownMisses.clear();
  codexRolloutKnownMisses.clear();
}
// The live entries a build lacks are files deleted since the last walk or
// files born after this one read their directory; the stat tells them apart.
function keepLearnedEntries<T>(
  live: Map<string, T> | null,
  built: Map<string, T>,
  pathOf: (entry: T) => string,
): void {
  if (!live) return;
  for (const [id, entry] of live) {
    if (!built.has(id) && fs.existsSync(pathOf(entry))) built.set(id, entry);
  }
}
// What the daemon learns about a session's transcript outside a walk (the
// watcher's chosen copy, a probe hit, an ownership check) goes into the live
// index here, so every lookup, the settle verdict's included, sees it at once.
export function learnSessionFile(
  sessionId: string,
  file: SessionFileInfo,
): void {
  sessionFileIndex?.set(sessionId, file);
  sessionFileKnownMisses.delete(sessionId);
  sessionFilePendingMisses.delete(`all:${sessionId}`);
}

function rebuildSessionFileIndex(): void {
  sessionFileIndexGeneration++;
  sessionFileIndexController?.abort();
  sessionFileIndexRefresh = null;
  const home = process.env.HOME || "";
  installSessionFileIndex(home, buildSessionFileIndex(home));
}

// The periodic path. The cold sync build blocked the loop 6s at boot under
// load (LOOP-FREEZE 2026-09-02, collectResourceSnapshot → sessionBorrowsProcess
// → this walk) and again every TTL; the same walk on the libuv pool costs the
// loop nothing, and lookups keep answering from the previous map meanwhile
// (hits are stat-validated, so a stale map is never wrong, only incomplete).
// One refresh in flight at a time; the boot path kicks the first one so the
// first lookup rarely has to build cold.
let sessionFileIndexRefresh: Promise<void> | null = null;
let sessionFileIndexRefreshHome = "";
export let sessionFileIndexGeneration = 0;
export let sessionFileIndexReady = false;
// The HOME whose installed map came from a finished walk. A refresh walks for
// minutes under load and clears `ready` meanwhile, but this map stays whole.
let sessionFileIndexCompleteHome: string | null = null;
let sessionFileIndexController: AbortController | null = null;
export function refreshSessionFileIndex(): Promise<void> {
  const home = process.env.HOME || "";
  if (sessionFileIndexRefresh && sessionFileIndexRefreshHome === home)
    return sessionFileIndexRefresh;
  sessionFileIndexController?.abort();
  sessionFileIndexReady = false;
  const controller = new AbortController();
  sessionFileIndexController = controller;
  const generation = ++sessionFileIndexGeneration;
  sessionFileIndexRefreshHome = home;
  const startedAt = Date.now();
  const pending = buildSessionFileIndexAsync(
    home,
    controller.signal,
    (store, files) => {
      if (
        controller.signal.aborted ||
        generation !== sessionFileIndexGeneration ||
        (process.env.HOME || "") !== home
      )
        return;
      if (
        !sessionFileIndex ||
        !codexRolloutIndex ||
        sessionFileIndexHome !== home
      ) {
        installSessionFileIndex(
          home,
          { index: new Map(), codexRollouts: new Map() },
          false,
        );
      }
      recordIndexFiles(
        { index: sessionFileIndex!, codexRollouts: codexRolloutIndex! },
        store,
        files,
      );
    },
  )
    .then((built) => {
      if (
        !controller.signal.aborted &&
        generation === sessionFileIndexGeneration &&
        (process.env.HOME || "") === home
      )
        installSessionFileIndex(home, built, true, startedAt);
    })
    .catch(() => {})
    .finally(() => {
      if (sessionFileIndexRefresh === pending) sessionFileIndexRefresh = null;
    });
  sessionFileIndexRefresh = pending;
  return pending;
}

/** The boot path: an empty index first, so the status file replay and the
 *  first hook pushes take the miss path (a pending miss, null, no walk) while
 *  the refresh lands the real map off the loop. Every replayed session would
 *  otherwise hit the cold sync build before the warmup finished. */
export function primeSessionFileIndexAtBoot(): Promise<void> {
  installSessionFileIndex(
    process.env.HOME || "",
    { index: new Map(), codexRollouts: new Map() },
    false,
  );
  return refreshSessionFileIndex();
}

/** Resolves once an index for the current HOME exists. Awaiting this before a
 *  lookup is what keeps the lookup's cold rebuild off the loop. */
export function ensureSessionFileIndex(): Promise<void> {
  if (
    sessionFileIndexReady &&
    sessionFileIndex &&
    sessionFileIndexHome === (process.env.HOME || "")
  )
    return Promise.resolve();
  return refreshSessionFileIndex();
}

/** Like ensureSessionFileIndex, but a refresh over a complete map does not
 *  hold the lookup: it answers from that map (hits are stat-validated) and the
 *  recent probe covers what the walk has not reached. Waiting out the walk
 *  held message delivery for over a minute under load. */
function ensureSessionFileLookups(): Promise<void> {
  if (
    sessionFileIndex &&
    sessionFileIndexCompleteHome === (process.env.HOME || "")
  )
    return Promise.resolve();
  return ensureSessionFileIndex();
}

/** Test seam: when the index was last built (0 while none exists). */
export function sessionFileIndexBuiltAtForTests(): number {
  return sessionFileIndexBuiltAt;
}

// The shared freshness policy for both index maps: stat-validated hits, one
// throttled rebuild for an unseen miss, misses confirmed by a fresh walk
// remembered until the next rebuild. See the block comment above.
function indexedSessionLookup<T>(
  getMap: () => Map<string, T> | null,
  pathOf: (entry: T) => string,
  knownMisses: Set<string>,
  sessionId: string,
): T | null {
  let rebuiltThisCall = false;
  if (!getMap() || sessionFileIndexHome !== (process.env.HOME || "")) {
    // A build already in flight lands the map off the loop; answer null
    // meanwhile rather than walk the stores on the loop (1s at load 60).
    if (daemonWorkersEnabled()) {
      void refreshSessionFileIndex();
      return null;
    }
    if (sessionFileIndexRefresh) return null;
    rebuildSessionFileIndex();
    rebuiltThisCall = true;
  } else if (Date.now() - sessionFileIndexBuiltAt > SESSION_FILE_INDEX_TTL_MS) {
    void refreshSessionFileIndex(); // serve the current map; the fresh one lands async
  }
  let hit = getMap()!.get(sessionId);
  if (hit !== undefined && !fs.existsSync(pathOf(hit))) {
    getMap()!.delete(sessionId);
    hit = undefined;
  }
  if (hit === undefined && !knownMisses.has(sessionId)) {
    const missKey = `${getMap() === codexRolloutIndex ? "codex:" : "all:"}${sessionId}`;
    const firstMissedAt = sessionFilePendingMisses.get(missKey);
    if (
      rebuiltThisCall ||
      (firstMissedAt !== undefined && firstMissedAt < sessionFileIndexBuiltAt)
    ) {
      // Confirmed absent: by the walk this call just did, or by a walk that
      // started after the id first missed. Remembered until the next build.
      knownMisses.add(sessionId);
      sessionFilePendingMisses.delete(missKey);
    } else {
      // An UNSEEN id missing from the index: the file may have been created
      // since the last walk (a fresh session, a repair write). Ask for a fresh
      // build OFF the loop — one per window — and answer null meanwhile; the
      // caller retries and the next call answers from the fresh map. The old
      // sync rebuild here, cleared of its known misses by every install, walked
      // the whole tree every 2s for as long as any session had no transcript:
      // 9 freezes of up to 47s in 8 minutes on a busy disk (2026-09-02).
      if (firstMissedAt === undefined)
        sessionFilePendingMisses.set(missKey, Date.now());
      if (
        Date.now() - sessionFileIndexBuiltAt >
        SESSION_FILE_INDEX_MISS_REBUILD_MS
      )
        void refreshSessionFileIndex();
    }
  }
  return hit ?? null;
}

// Per-call ground truth for the window the index can't see. Delivery and
// resume paths routinely query a session id BEFORE its transcript exists (the
// cold-boot injection window), and a confirmed miss is remembered until the
// next rebuild — so without this, a transcript that lands moments after the
// first query would stay invisible for minutes. Creating a top-level session
// file bumps its parent dir's mtime, so statting the store's dirs and probing
// only fresh ones (direct existsSync where the filename is the id) closes the
// window at ~1ms. Nested claude layouts (subagents, workflow runs) are not
// probed: those agents are reached through their parent and tolerate index
// latency.
type RecentSessionScan = {
  home: string;
  generation: number;
  at: number;
  pending: Promise<SessionFileInfo | null>;
  value?: SessionFileInfo | null;
};
const recentSessionScans = new Map<string, RecentSessionScan>();
export async function freshSessionObservation(
  sessionId: string,
  codexOnly: boolean,
  complete = false,
): Promise<SessionFileInfo | null> {
  const home = process.env.HOME || "";
  const generation = sessionFileIndexGeneration;
  const job: Extract<ScanJob, { name: "recent" }> = {
    name: "recent",
    home,
    sessionId,
    since: sessionFileIndexBuiltAt - 60_000,
    codexOnly,
    complete,
    claudeRoots: claudeProjectsDirs(home),
  };
  let rows: ScanRow[];
  if (daemonWorkersEnabled()) {
    rows = await collectScan(job);
  } else rows = await recentScan(job);
  if (
    home !== (process.env.HOME || "") ||
    generation !== sessionFileIndexGeneration
  )
    throw new ScanCancelled("session root changed");
  const row = rows[0];
  return row?.type === "recent"
    ? { path: row.path, agentType: row.agentType as AgentClientId }
    : null;
}
function recentSessionObservation(
  sessionId: string,
  codexOnly: boolean,
): SessionFileInfo | null {
  const home = process.env.HOME || "",
    key = `${codexOnly}:${sessionId}`;
  const existing = recentSessionScans.get(key);
  if (
    existing?.home === home &&
    existing.generation === sessionFileIndexGeneration &&
    (existing.value === undefined || Date.now() - existing.at < 2_000)
  )
    return existing.value ?? null;
  if (recentSessionScans.size >= 512)
    recentSessionScans.delete(recentSessionScans.keys().next().value!);
  const entry: RecentSessionScan = {
    home,
    generation: sessionFileIndexGeneration,
    at: Date.now(),
    pending: freshSessionObservation(sessionId, codexOnly),
  };
  recentSessionScans.set(key, entry);
  void entry.pending.then(
    (value) => {
      if (
        recentSessionScans.get(key) !== entry ||
        home !== (process.env.HOME || "") ||
        entry.generation !== sessionFileIndexGeneration
      )
        return;
      entry.value = value;
      entry.at = Date.now();
      if (value) {
        if (codexOnly) {
          codexRolloutIndex?.set(sessionId, value.path);
          codexRolloutKnownMisses.delete(sessionId);
        } else learnSessionFile(sessionId, value);
      }
    },
    () => {
      if (recentSessionScans.get(key) === entry) recentSessionScans.delete(key);
    },
  );
  return null;
}
export async function awaitRecentSessionFile(
  sessionId: string,
  codexOnly = false,
): Promise<SessionFileInfo | null> {
  // The boot index is empty until its first walk lands, and the recent scan
  // only sees directories changed since that empty install. Without this wait
  // every transcript already on disk reads as missing for the first minutes of
  // a daemon's life, which is when a restart asks.
  await ensureSessionFileLookups();
  const hit = findSessionFile(sessionId, { staleOk: true });
  if (hit) return hit;
  recentSessionObservation(sessionId, codexOnly);
  try {
    await recentSessionScans.get(`${codexOnly}:${sessionId}`)?.pending;
  } catch {}
  return findSessionFile(sessionId, { staleOk: true });
}
export async function refreshRecentSessionFile(
  sessionId: string,
  codexOnly = false,
): Promise<void> {
  recentSessionObservation(sessionId, codexOnly);
  await recentSessionScans.get(`${codexOnly}:${sessionId}`)?.pending;
}

function probeRecentSessionFiles(sessionId: string): SessionFileInfo | null {
  return recentSessionObservation(sessionId, false);
}

// Two freshness tiers, chosen by the CALLER's tolerance:
// - default: per-call ground truth. A miss runs the recent-changes probe, so a
//   transcript created since the last walk is still found. For delivery,
//   resume/repair, the fork fast path — anywhere acting on "missing" is wrong
//   or destructive.
// - staleOk: index-only. A miss answers null with no further IO. For bulk
//   periodic sweeps (status reconcile, git sweep, agent-type hints) that query
//   hundreds of chronically fileless sessions per tick — per-miss probing there
//   would rebuild the very syscall storm the index removed, and those sweeps
//   re-run anyway, so index-freshness (≤2s for unseen ids via the miss rebuild,
//   ≤TTL otherwise) is enough.
export function findSessionFile(
  sessionId: string,
  opts?: { staleOk?: boolean },
): SessionFileInfo | null {
  let hit = indexedSessionLookup(
    () => sessionFileIndex,
    (e) => e.path,
    sessionFileKnownMisses,
    sessionId,
  );
  if (!hit && !opts?.staleOk) {
    hit = probeRecentSessionFiles(sessionId);
    if (hit) learnSessionFile(sessionId, hit);
  }
  if (hit) return hit;

  // OpenCode sessions live in the SQLite store (~/.local/share/opencode/opencode.db),
  // not a per-session file, so the "path" is the DB itself and it cannot be
  // enumerated into the index. This lets callers that only need the agent type /
  // a stat resolve opencode; the transcript-tail path reads binary DB bytes and
  // safely defers (classifyOpencodeTranscriptTail returns "unknown" on
  // unparseable input) — opencode status is authoritatively driven from
  // processOpencodeSession, which reads the DB directly.
  if (sessionId.startsWith("ses_") && sessionExistsInOpencodeDb(sessionId)) {
    return { path: opencodeDbPath(), agentType: "opencode" };
  }

  return null;
}

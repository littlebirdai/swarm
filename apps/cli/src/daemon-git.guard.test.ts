import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const DAEMON_WORKTREE_GIT_MODULES = [
  "agentReviewsHost.ts",
  "cloud/liveSync.ts",
  "cloud/liveSyncJobs.ts",
  "daemon-commands/start-session.ts",
  "daemon.ts",
  "execution/worktree-lock-file.ts",
  "folderSync.ts",
  "hostDiskSweep.ts",
  "land/prune.ts",
  "gitPlane.ts",
  "git-plane-sweeps.ts",
  "gitRepoProbe.ts",
  "mergeBack.ts",
  "repoMirror.ts",
  "wipSnapshot.ts",
  "workflow/gitMergeTree.ts",
  "workflow/runDirs.ts",
  "workflow/runWorktree.ts",
  "workspace/contract.ts",
  "workspace/lifecycle.ts",
  "workspace/pool/manager.ts",
  "workspace/portReservations.ts",
  "workspace/share.ts",
  "workspace/worktreeAdd.ts",
  "worktreeGc.ts",
  "worktreeLegacy.ts",
];

const MODULES_THAT_REUSE_A_GUARDED_RUNNER = {
  "execution/owned-worktree.ts": "./worktree-lock-file.js",
  "gitActivity.ts": "./repoMirror.js",
  "worktreeMirror.ts": "./repoMirror.js",
};

const read = (file: string) =>
  fs.readFileSync(path.join(import.meta.dir, file), "utf8");

function withoutComments(source: string) {
  return source.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
}

function unguardedGitCalls(text: string) {
  const source = withoutComments(text);
  const findings: string[] = [];
  for (const match of source.matchAll(/(["'`])git\1\s*,\s*/gu)) {
    const rest = source.slice(match.index + match[0].length);
    if (!/^(\.\.\.)?daemon(Git|WorktreeAdd)Args(At)?\(/u.test(rest))
      findings.push(source.slice(match.index, match.index + 80));
  }
  const shellPatterns = [
    /\b(_?exec\w*|spawn\w*)\(\s*["'`]git\s/gu,
    /(\||&&|;)\s*git\s/gu,
    /\$\(\s*git\s/gu,
    /["'`]git\s+(-C|rev-list|pack-objects|index-pack|update-ref|read-tree)\s/gu,
  ];
  const shellCalls = new Map<number, string>();
  for (const pattern of shellPatterns)
    for (const match of source.matchAll(pattern))
      shellCalls.set(match.index, source.slice(match.index, match.index + 80));
  return [...findings, ...shellCalls.values()];
}

test("every daemon git call on a worktree goes through daemonGitArgs", () => {
  const findings = DAEMON_WORKTREE_GIT_MODULES.flatMap((file) => {
    const source = read(file);
    const calls =
      source.match(/daemon(Git|WorktreeAdd)Args(At)?\(/gu)?.length ?? 0;
    return [
      ...unguardedGitCalls(source).map((call) => `${file}: ${call}`),
      ...(calls > 0 ? [] : [`${file}: no daemon git call`]),
    ];
  });
  expect(findings).toEqual([]);
});

test("modules without their own git spawn reuse a guarded runner", () => {
  for (const [file, runner] of Object.entries(
    MODULES_THAT_REUSE_A_GUARDED_RUNNER,
  )) {
    const source = read(file);
    expect({ file, unguarded: unguardedGitCalls(source) }).toEqual({
      file,
      unguarded: [],
    });
    expect({ file, imports: source.includes(`from "${runner}"`) }).toEqual({
      file,
      imports: true,
    });
  }
});

test("the scan finds each form of an unguarded git call", () => {
  const unguarded = [
    'execFileSync("git", ["-C", cwd, "status"]);',
    "execSync(`git status`);",
    'execSync("git rev-parse --abbrev-ref HEAD", { cwd });',
    "execSync('git rev-parse HEAD');",
    "execFileAsync(`git status`);",
    "const line = `${pack} | git index-pack --stdin`;",
    "const pack = `git rev-list --objects ${sha}`;",
    "const branch = `BR=$(git rev-parse --abbrev-ref HEAD)`;",
  ];
  for (const call of unguarded)
    expect({ call, found: unguardedGitCalls(call).length }).toEqual({
      call,
      found: 1,
    });
  expect(
    unguardedGitCalls(
      'spawn("git", daemonGitArgs(args));\nexecFileAsync("git", daemonGitArgsAt(cwd, args));\nconst line = `${DAEMON_GIT_SHELL} -C ${dir} update-ref`;',
    ),
  ).toEqual([]);
});

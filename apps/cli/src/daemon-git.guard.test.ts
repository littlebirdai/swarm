import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const DAEMON_WORKTREE_GIT_MODULES = [
  "execution/worktree-lock-file.ts",
  "gitPlane.ts",
  "gitRepoProbe.ts",
  "mergeBack.ts",
  "repoMirror.ts",
  "wipSnapshot.ts",
  "workflow/gitMergeTree.ts",
  "workflow/runWorktree.ts",
  "workspace/lifecycle.ts",
  "workspace/pool/manager.ts",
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

function unguardedGitCalls(source: string) {
  const findings: string[] = [];
  for (const match of source.matchAll(/(["'`])git\1\s*,\s*/gu)) {
    const rest = source.slice(match.index + match[0].length);
    if (!/^(\.\.\.)?daemon(Git|WorktreeAdd)Args(At)?\(/u.test(rest))
      findings.push(source.slice(match.index, match.index + 80));
  }
  for (const match of source.matchAll(
    /\b(exec|execSync|execFile|spawn|spawnSync)\(\s*`git\s/gu,
  ))
    findings.push(source.slice(match.index, match.index + 80));
  return findings;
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

test("the scan finds an unguarded git call", () => {
  expect(
    unguardedGitCalls(
      'execFileSync("git", ["-C", cwd, "status"]);\nexecSync(`git status`);\nspawn("git", daemonGitArgs(args));',
    ),
  ).toHaveLength(2);
});

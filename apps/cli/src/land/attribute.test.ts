// Which paths a session's shell command wrote (attribute.ts shellWrites). A relative path is the command's own
// directory's: a session in another repository, or in a worktree nested under this checkout, that wrote
// `.swarm/flows/change.swarm` wrote its own copy. Before, every checkout's change.swarm showed as "also edited by" each
// session that ever wrote one anywhere.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { shellWrites } from "./attribute";

let tmp: string;
let root: string;
let other: string;
const repo = (dir: string) => {
  fs.mkdirSync(path.join(dir, ".swarm", "flows"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".swarm", "flows", "change.swarm"), "x");
  spawnSync("git", ["init", "-q", dir]);
};
beforeEach(() => {
  tmp = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "attr-relpaths-")),
  );
  root = path.join(tmp, "app");
  other = path.join(tmp, "union");
  repo(root);
  repo(other);
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const WRITE = "sed -i '' 's/a/b/' .swarm/flows/change.swarm";

describe("a shell command's relative paths", () => {
  test("are this checkout's when the command ran in it, from its root or a directory inside it", () => {
    expect(shellWrites(WRITE, root, root)).toEqual([
      ".swarm/flows/change.swarm",
    ]);
    fs.mkdirSync(path.join(root, "apps", "cli"), { recursive: true });
    expect(shellWrites(WRITE, path.join(root, "apps", "cli"), root)).toEqual([
      ".swarm/flows/change.swarm",
    ]);
  });

  test("are never this checkout's when the command ran in another repository", () => {
    expect(shellWrites(WRITE, other, root)).toEqual([]);
    expect(shellWrites(`cd ${other} && ${WRITE}`, other, root)).toEqual([]);
  });

  test("are the nested worktree's, not this checkout's, when the command ran in a worktree under it", () => {
    const wt = path.join(root, ".conductor", "feat");
    fs.mkdirSync(path.join(wt, ".swarm", "flows"), { recursive: true });
    fs.writeFileSync(path.join(wt, ".git"), "gitdir: elsewhere\n");
    expect(
      shellWrites("sed -i '' 's/a/b/' .swarm/flows/missing.swarm", wt, root),
    ).toEqual([]);
    expect(shellWrites(WRITE, wt, root)).not.toContain(
      ".swarm/flows/change.swarm",
    );
  });

  test("an absolute path inside this checkout is its own wherever the command ran", () => {
    expect(
      shellWrites(
        `sed -i '' 's/a/b/' ${path.join(root, ".swarm/flows/change.swarm")}`,
        other,
        root,
      ),
    ).toEqual([".swarm/flows/change.swarm"]);
  });
});

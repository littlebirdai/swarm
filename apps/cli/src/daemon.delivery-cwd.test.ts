import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveResumeCwd } from "./projectPathResolver.js";

// 2026-09-22: a session that had run for three hours in /Users/ashot/src/codecast
// on the Mac was taken over by the Linux box when the Mac looked offline for two
// minutes. The box had a checkout of the same remote at /home/ubuntu/work/codecast,
// but both the rebuild (regenerationCwd) and the delivery fallback
// (startFreshSessionForDelivery) checked only fs.existsSync(project_path), found
// nothing, and the fallback started claude in $HOME. The server row then read
// project_path=/home/ubuntu, and moving the session back to the Mac refused it
// with "recorded path unknown". Both decisions now go through the resume
// resolver (git remote, then convention), and $HOME is only for a conversation
// that names no project at all.

const MAC = "/Users/ashot/src/codecast";
const LINUX = "/home/ubuntu/work/codecast";
const LINUX_HOME = "/home/ubuntu";
const REMOTE = "git@github.com:codecast-sh/codecast.git";
const conversation = {
  project_path: MAC,
  git_root: MAC,
  git_remote_url: REMOTE,
};
const onLinux = (p: string) =>
  p === LINUX || p === LINUX_HOME || p === `${LINUX}/apps/cli`;
const noConvention = () => null;

describe("delivery on a machine that lacks the recorded project path", () => {
  test("a foreign subpath is placed under the local checkout by the recorded root seed", async () => {
    const cwd = await resolveResumeCwd({
      recordedCwd: `${MAC}/apps/cli`,
      recordedRoot: MAC,
      // The convention resolver is asked about the ROOT, whose basename is the repo.
      resolveLocalRepo: (p) => (p === MAC ? LINUX : null),
      exists: onLinux,
    });
    expect(cwd).toBe(`${LINUX}/apps/cli`);
  });
});

// Source invariants: the two cwd decisions must stay on the resolver. These
// read daemon.ts text and do not execute the daemon.
const daemonSource = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "daemon.ts"),
  "utf8",
);

describe("delivery cwd invariants", () => {
  test("regenerationCwd is the resume resolver, not an existence check", () => {
    const start = daemonSource.indexOf("async function regenerationCwd");
    expect(start).toBeGreaterThan(-1);
    const body = daemonSource.slice(start, start + 600);
    expect(body).toContain("resolveResumeCwdOrRefuse(");
    expect(body).not.toContain("existsSync");
  });
});

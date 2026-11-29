import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  movedProjectPath,
  pushSessionFiles,
  realMoveFilesDeps,
  stopAtDeadline,
} from "./move-files.js";
import type { RemoteHost } from "./session-move.js";
import { pollUntil } from "../test-helpers/pollUntil.js";

const host: RemoteHost = {
  address: "studio",
  user: "me",
  keyPath: "/keys/studio",
  remoteBaseDir: "/home/me/work",
};

test("a session in a subfolder lands in the same subfolder of the copied checkout", () => {
  expect(
    movedProjectPath(
      "/Users/me/src/app",
      "/Users/me/src/app/web",
      "/home/me/src/app",
    ),
  ).toBe("/home/me/src/app/web");
  expect(
    movedProjectPath(
      "/Users/me/src/app",
      "/Users/me/src/app",
      "/home/me/src/app",
    ),
  ).toBe("/home/me/src/app");
  expect(() =>
    movedProjectPath("/Users/me/src/app", "/Users/me/other", "/r"),
  ).toThrow("not inside");
});

test("the whole checkout crosses, and the copied folder comes back", async () => {
  const pushed: string[] = [];
  const remote = await pushSessionFiles(
    "/Users/me/src/app/web",
    "studio-device",
    {
      hostFor: async (device) => (device === "studio-device" ? host : null),
      realpath: (p) => p,
      rootOf: () => "/Users/me/src/app",
      push: async (target, root) => {
        expect(target).toBe(host);
        pushed.push(root);
        return { remote: "/home/me/src/app" };
      },
    },
  );
  expect(pushed).toEqual(["/Users/me/src/app"]);
  expect(remote).toBe("/home/me/src/app/web");
});

test("an unknown destination or a failed copy stops with its reason", async () => {
  const deps = {
    realpath: (p: string) => p,
    rootOf: (p: string) => p,
    push: async () => ({ remote: "/r", error: "rsync: connection closed" }),
  };
  await expect(
    pushSessionFiles("/a", "nowhere", { ...deps, hostFor: async () => null }),
  ).rejects.toThrow("No host is registered for device nowhere");
  await expect(
    pushSessionFiles("/a", "studio", { ...deps, hostFor: async () => host }),
  ).rejects.toThrow("rsync: connection closed");
});

test("a session reached through a symlink copies the real checkout and lands in its subfolder", async () => {
  const base = mkdtempSync(join(tmpdir(), "move-files-"));
  try {
    const repo = join(base, "app");
    mkdirSync(join(repo, "web"), { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
    git("init", "-q");
    git(
      "-c",
      "user.email=fixture",
      "-c",
      "user.name=a",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "init",
    );
    const link = join(base, "link");
    symlinkSync(repo, link);
    const real = await realMoveFilesDeps(() => {});
    const pushed: string[] = [];
    const deps = {
      ...real,
      hostFor: async () => host,
      push: async (_target: RemoteHost, root: string) => {
        pushed.push(root);
        return { remote: "/home/me/src/app" };
      },
    };
    expect(
      await pushSessionFiles(join(link, "web"), "studio-device", deps),
    ).toBe("/home/me/src/app/web");
    expect(pushed).toEqual([realpathSync.native(repo)]);
    const outside = join(base, "outside");
    mkdirSync(outside);
    await expect(
      pushSessionFiles(outside, "studio-device", {
        ...deps,
        rootOf: () => repo,
      }),
    ).rejects.toThrow("is not inside");
    expect(pushed).toHaveLength(1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a copy stops itself at the deadline it was given", async () => {
  const stops: string[] = [];
  stopAtDeadline(Date.now() + 20, () => stops.push("soon"));
  stopAtDeadline(Date.now() - 1_000, () => stops.push("late"));
  const never = stopAtDeadline(Date.now() + 60_000, () => stops.push("never"));
  try {
    await pollUntil(() => stops.length === 2, "both due deadlines fire");
    expect(stops.sort()).toEqual(["late", "soon"]);
  } finally {
    clearTimeout(never);
  }
});

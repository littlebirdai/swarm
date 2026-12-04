import { expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  movedProjectPath,
  pushSessionFiles,
  realMoveFilesDeps,
  runUntilDeadline,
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

test("a child folder whose name starts with two dots is inside the checkout", () => {
  expect(movedProjectPath("/src/app", "/src/app/..foo", "/r")).toBe("/r/..foo");
  expect(() => movedProjectPath("/src/app", "/src/other", "/r")).toThrow(
    "not inside",
  );
  expect(() => movedProjectPath("/src/app", "/src", "/r")).toThrow(
    "not inside",
  );
});

const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

test("a copy run by hand with a deadline is stopped at it, with every process it started", async () => {
  const base = mkdtempSync(join(tmpdir(), "move-deadline-"));
  try {
    const pidFile = join(base, "grandchild");
    const code = await runUntilDeadline(
      [pidFile],
      Date.now() + 300,
      {
        cmd: "sh",
        prefixArgs: ["-c", 'sleep 30 & echo $! > "$1"; wait', "copy"],
      },
      false,
    );
    expect(code).not.toBe(0);
    const grandchild = Number(readFileSync(pidFile, "utf8"));
    await pollUntil(() => gone(grandchild), "the copy's own child stops");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a copy that ends before its deadline keeps its exit code, and nothing is signalled after it exits", async () => {
  const base = mkdtempSync(join(tmpdir(), "move-deadline-"));
  try {
    const pidFile = join(base, "grandchild");
    const code = await runUntilDeadline(
      [pidFile],
      Date.now() + 60_000,
      {
        cmd: "sh",
        prefixArgs: ["-c", 'sleep 30 & echo $! > "$1"; exit 3', "copy"],
      },
      false,
    );
    expect(code).toBe(3);
    const grandchild = Number(readFileSync(pidFile, "utf8"));
    expect(gone(grandchild)).toBe(false);
    process.kill(grandchild, "SIGKILL");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a copy run by hand stops only its own work at the deadline, never a sibling in its group", async () => {
  const base = mkdtempSync(join(tmpdir(), "move-sibling-"));
  try {
    const script = join(base, "copy.ts");
    const pidFile = join(base, "grandchild");
    const siblingFile = join(base, "sibling");
    writeFileSync(
      script,
      [
        `import { runUntilDeadline } from ${JSON.stringify(join(import.meta.dir, "move-files.ts"))};`,
        `process.exit(await runUntilDeadline([${JSON.stringify(pidFile)}], Date.now() + 500, {`,
        '  cmd: "sh",',
        `  prefixArgs: ["-c", 'sleep 30 & echo $! > "$1"; wait', "copy"],`,
        "}));",
      ].join("\n"),
    );
    const env = { ...process.env };
    delete env.SWARM_COPY_GROUP_LEADER;
    const group = spawn(
      "sh",
      [
        "-c",
        'sleep 30 & echo $! > "$1"; exec "$2" "$3"',
        "group",
        siblingFile,
        process.execPath,
        script,
      ],
      { detached: true, stdio: "ignore", env },
    );
    const exited = new Promise((resolve) => group.on("exit", resolve));
    await exited;
    const sibling = Number(readFileSync(siblingFile, "utf8"));
    const grandchild = Number(readFileSync(pidFile, "utf8"));
    await pollUntil(() => gone(grandchild), "the copy's own work stops");
    expect(gone(sibling)).toBe(false);
    process.kill(sibling, "SIGKILL");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

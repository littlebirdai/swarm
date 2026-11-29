import { expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config/types.js";
import { strictStub } from "../test-helpers/strictStub.js";
import { spawn } from "node:child_process";
import { pollUntil } from "../test-helpers/pollUntil.js";
import { abortCopies, copiedFolder, handleCloudCommand } from "./cloud.js";
import { executeRemoteCommand } from "./dispatch.js";
import type { CommandOutcome, DaemonCommandDeps } from "./dependencies.js";

function daemon(result: { code: number; stdout: string; stderr: string }) {
  const calls: string[][] = [];
  const options: unknown[] = [];
  const logs: string[] = [];
  const deps = strictStub<DaemonCommandDeps>("daemon", {
    runCastCommand: async (
      args: string[],
      opts?: { onSpawn?: (pid: number) => void },
    ) => {
      calls.push(args);
      options.push(opts);
      return result;
    },
    log: (line: string) => {
      logs.push(line);
    },
  });
  return { deps, calls, options, logs };
}

const args = JSON.stringify({
  conversation_id: "conversation-1",
  move_id: "move-1",
  project_path: "/Users/me/src/app",
  to_device_id: "studio-device",
  expires_at: Date.now() + 60_000,
});

test("move_files copies through cast remote push-files and returns the copied folder", async () => {
  const d = daemon({
    code: 0,
    stdout: 'progress\n{"remote_path":"/home/me/src/app"}\n',
    stderr: "",
  });
  const outcome: CommandOutcome = {};
  await handleCloudCommand(d.deps, outcome, "move_files", args);
  expect(d.calls).toEqual([
    [
      "remote",
      "push-files",
      "--path",
      "/Users/me/src/app",
      "--to-device",
      "studio-device",
      "--deadline",
      String(JSON.parse(args).expires_at),
    ],
  ]);
  expect(d.options).toEqual([
    {
      timeoutMs: expect.any(Number),
      killGroup: true,
      onSpawn: expect.any(Function),
    },
  ]);
  const { timeoutMs } = d.options[0] as { timeoutMs: number };
  expect(timeoutMs).toBeGreaterThan(0);
  expect(timeoutMs).toBeLessThanOrEqual(60_000);
  expect(outcome).toEqual({
    result: JSON.stringify({ remote_path: "/home/me/src/app" }),
  });
});

test("a failed copy, or one that names no folder, is an error", async () => {
  for (const result of [
    { code: 1, stdout: "", stderr: "rsync: connection closed" },
    { code: 0, stdout: "done\n", stderr: "" },
  ]) {
    const d = daemon(result);
    const outcome: CommandOutcome = {};
    await handleCloudCommand(d.deps, outcome, "move_files", args);
    expect(outcome.result).toBeUndefined();
    expect(outcome.error).toContain("copy failed");
  }
  const missing: CommandOutcome = {};
  await handleCloudCommand(
    daemon({ code: 0, stdout: "", stderr: "" }).deps,
    missing,
    "move_files",
    "{}",
  );
  expect(missing.error).toContain("missing project_path");
});

test("the copied folder is read from the last line of output", () => {
  expect(copiedFolder('{"remote_path":"/r"}')).toBe("/r");
  expect(copiedFolder("not json")).toBeNull();
  expect(copiedFolder("")).toBeNull();
});

test("the daemon routes move_files to the copy and reports its result", async () => {
  const logs: string[] = [];
  const reported: unknown[] = [];
  const fetchTarget: {
    fetch(...args: Parameters<typeof fetch>): ReturnType<typeof fetch>;
  } = globalThis;
  const fetchMock = spyOn(fetchTarget, "fetch").mockImplementation(
    async (_input, init) => {
      reported.push(JSON.parse(String(init?.body)));
      return new Response("{}");
    },
  );
  try {
    const deps = strictStub<DaemonCommandDeps>("daemon", {
      runCastCommand: async () => ({
        code: 0,
        stdout: '{"remote_path":"/home/me/src/app"}',
        stderr: "",
      }),
      log: (line: string) => {
        logs.push(line);
      },
      dropClaim: () => {},
      takePrimedClaim: async () => ({ claimed: true }),
      holdClaim: () => {},
      bootId: "boot-1",
    });
    await executeRemoteCommand(
      deps,
      "command-1",
      "move_files",
      strictStub<Config>("config", {
        convex_url: "https://fixture.convex.cloud",
        auth_token: "token",
      }),
      args,
    );
  } finally {
    fetchMock.mockRestore();
  }
  expect(
    logs.some(
      (line) =>
        line.includes("[CMD] move_files (command-1)") &&
        line.endsWith('-> ok result={"remote_path":"/home/me/src/app"}'),
    ),
  ).toBe(true);
  expect(reported).toMatchObject([
    {
      result: JSON.stringify({ remote_path: "/home/me/src/app" }),
      boot_id: "boot-1",
    },
  ]);
});

test("a copy past its deadline does not start, and the daemon runs the copy beside other commands", async () => {
  const d = daemon({ code: 0, stdout: "", stderr: "" });
  const outcome: CommandOutcome = {};
  await handleCloudCommand(
    d.deps,
    outcome,
    "move_files",
    JSON.stringify({ ...JSON.parse(args), expires_at: Date.now() - 1 }),
  );
  expect(d.calls).toEqual([]);
  expect(outcome.error).toBe("move_files: the copy deadline passed");
  expect(
    readFileSync(join(import.meta.dir, "..", "daemon.ts"), "utf8"),
  ).toMatch(
    /DETACHED_COMMANDS: ReadonlySet<string> = new Set\(\[[^\]]*"move_files"/,
  );
});

function copyGroup() {
  const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  child.unref();
  const exited = new Promise<void>((resolve) =>
    child.on("exit", () => resolve()),
  );
  const alive = () => {
    try {
      process.kill(-child.pid!, 0);
      return true;
    } catch {
      return false;
    }
  };
  return { pid: child.pid!, alive, exited };
}

test("a finished copy leaves no process of its group behind", async () => {
  const group = copyGroup();
  const deps = strictStub<DaemonCommandDeps>("daemon", {
    runCastCommand: async (
      _args: string[],
      opts?: { onSpawn?: (pid: number) => void },
    ) => {
      opts?.onSpawn?.(group.pid);
      return { code: 0, stdout: '{"remote_path":"/r"}', stderr: "" };
    },
    log: () => {},
  });
  const outcome: CommandOutcome = {};
  await handleCloudCommand(deps, outcome, "move_files", args);
  expect(outcome.result).toBe(JSON.stringify({ remote_path: "/r" }));
  await pollUntil(() => !group.alive(), "the copy group stops");
});

test("a copy that shutdown stops reports nothing, so the next daemon copies again", async () => {
  const reported: unknown[] = [];
  const fetchTarget: {
    fetch(...args: Parameters<typeof fetch>): ReturnType<typeof fetch>;
  } = globalThis;
  const fetchMock = spyOn(fetchTarget, "fetch").mockImplementation(
    async (_input, init) => {
      reported.push(JSON.parse(String(init?.body)));
      return new Response("{}");
    },
  );
  const group = copyGroup();
  try {
    const deps = strictStub<DaemonCommandDeps>("daemon", {
      bootId: "boot-1",
      runCastCommand: async (
        _args: string[],
        opts?: { onSpawn?: (pid: number) => void },
      ) => {
        opts?.onSpawn?.(group.pid);
        abortCopies();
        await group.exited;
        return { code: null, stdout: "", stderr: "" };
      },
      log: () => {},
      dropClaim: () => {},
      takePrimedClaim: async () => ({ claimed: true }),
      holdClaim: () => {},
    });
    await executeRemoteCommand(
      deps,
      "command-1",
      "move_files",
      strictStub<Config>("config", {
        convex_url: "https://fixture.convex.cloud",
        auth_token: "token",
      }),
      args,
    );
  } finally {
    fetchMock.mockRestore();
  }
  expect(reported).toEqual([]);
});

import { expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../config/types.js";
import { strictStub } from "../test-helpers/strictStub.js";
import { pollUntil } from "../test-helpers/pollUntil.js";
import { runCastCommand } from "../daemon.js";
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
      onExit: expect.any(Function),
    },
  ]);
  const { timeoutMs } = d.options[0] as { timeoutMs: number };
  expect(timeoutMs).toBeGreaterThan(60_000);
  expect(timeoutMs).toBeLessThanOrEqual(90_000);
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

const copyScript = (dir: string) => {
  const script = join(dir, "copy.ts");
  writeFileSync(
    script,
    [
      `import { runUntilDeadline } from ${JSON.stringify(join(import.meta.dir, "..", "remote", "move-files.ts"))};`,
      "const argv = process.argv.slice(2);",
      'const deadline = Number(argv[argv.indexOf("--deadline") + 1]);',
      'const pidFile = argv[argv.indexOf("--path") + 1];',
      "process.exit(await runUntilDeadline([pidFile], deadline, {",
      '  cmd: "sh",',
      `  prefixArgs: ["-c", 'sleep 30 & echo $! > "$1"; wait', "copy"],`,
      "}));",
    ].join("\n"),
  );
  return { cmd: process.execPath, prefixArgs: [script] };
};

const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

test("a copy started by the daemon is stopped at its deadline with every process in it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "move-copy-"));
  try {
    const pidFile = join(dir, "grandchild");
    const result = await runCastCommand(
      ["--path", pidFile, "--deadline", String(Date.now() + 800)],
      { killGroup: true, timeoutMs: 60_000 },
      copyScript(dir),
    );
    expect(result.code).not.toBe(0);
    const grandchild = Number(readFileSync(pidFile, "utf8"));
    await pollUntil(() => gone(grandchild), "the copy's grandchild stops");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a copy that shutdown stops reports nothing and leaves no process behind", async () => {
  const dir = mkdtempSync(join(tmpdir(), "move-copy-"));
  const pidFile = join(dir, "grandchild");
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
  const invocation = copyScript(dir);
  try {
    const deps = strictStub<DaemonCommandDeps>("daemon", {
      bootId: "boot-1",
      runCastCommand: (
        args: string[],
        opts?: Parameters<typeof runCastCommand>[1],
      ) =>
        runCastCommand(
          args.map((arg) => (arg === "/Users/me/src/app" ? pidFile : arg)),
          opts,
          invocation,
        ),
      log: () => {},
      dropClaim: () => {},
      takePrimedClaim: async () => ({ claimed: true }),
      holdClaim: () => {},
    });
    const running = executeRemoteCommand(
      deps,
      "command-1",
      "move_files",
      strictStub<Config>("config", {
        convex_url: "https://fixture.convex.cloud",
        auth_token: "token",
      }),
      args,
    );
    await pollUntil(
      () => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "",
      "the copy starts",
    );
    const grandchild = Number(readFileSync(pidFile, "utf8"));
    abortCopies();
    await running;
    await pollUntil(() => gone(grandchild), "the copy's grandchild stops");
    expect(reported).toEqual([]);
  } finally {
    fetchMock.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each([
  ["no answer", null],
  ["an unauthorized answer", { claimed: false, reason: "unauthorized" }],
  ["an answer for another daemon", { claimed: false, reason: "held_by_other" }],
] as const)(
  "a copy whose claim got %s does not run, and the next poll asks again",
  async (_name, answer) => {
    const forgotten: string[] = [];
    const ran: string[][] = [];
    const deps = strictStub<DaemonCommandDeps>("daemon", {
      bootId: "boot-1",
      runCastCommand: async (args: string[]) => {
        ran.push(args);
        return { code: 0, stdout: "", stderr: "" };
      },
      log: () => {},
      takePrimedClaim: async () => answer,
      forgetProcessedCommand: (id: string) => forgotten.push(id),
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
    expect(ran).toEqual([]);
    expect(forgotten).toEqual(["command-1"]);
  },
);

test("the daemon never signals a copy's group after the copy exited", async () => {
  const { spawn } = await import("node:child_process");
  const group = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  group.unref();
  try {
    const deps = strictStub<DaemonCommandDeps>("daemon", {
      runCastCommand: async (
        _args: string[],
        opts?: { onSpawn?: (pid: number) => void; onExit?: () => void },
      ) => {
        opts?.onSpawn?.(group.pid!);
        opts?.onExit?.();
        return { code: 0, stdout: '{"remote_path":"/r"}', stderr: "" };
      },
      log: () => {},
    });
    const outcome: CommandOutcome = {};
    await handleCloudCommand(deps, outcome, "move_files", args);
    abortCopies();
    expect(outcome.result).toBe(JSON.stringify({ remote_path: "/r" }));
    expect(gone(group.pid!)).toBe(false);
  } finally {
    process.kill(-group.pid!, "SIGKILL");
  }
});

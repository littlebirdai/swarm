import { expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config/types.js";
import { strictStub } from "../test-helpers/strictStub.js";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { releaseStrandedCommandClaims } from "../daemon.js";
import { pollUntil } from "../test-helpers/pollUntil.js";
import { copiedFolder, handleCloudCommand, killCopyGroups } from "./cloud.js";
import { executeRemoteCommand } from "./dispatch.js";
import type { CommandOutcome, DaemonCommandDeps } from "./dependencies.js";

function daemon(result: { code: number; stdout: string; stderr: string }) {
  const calls: string[][] = [];
  const options: unknown[] = [];
  const logs: string[] = [];
  const groups: string[] = [];
  const deps = strictStub<DaemonCommandDeps>("daemon", {
    runCastCommand: async (
      args: string[],
      opts?: { onSpawn?: (pid: number) => void },
    ) => {
      calls.push(args);
      options.push(opts);
      opts?.onSpawn?.(4242);
      return result;
    },
    trackCopyGroup: (pgid: number, until: number) => {
      groups.push(`track ${pgid} ${until}`);
      return () => groups.push(`untrack ${pgid}`);
    },
    log: (line: string) => {
      logs.push(line);
    },
  });
  return { deps, calls, options, logs, groups };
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
  expect(d.groups).toEqual([
    `track 4242 ${JSON.parse(args).expires_at}`,
    "untrack 4242",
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
    { result: JSON.stringify({ remote_path: "/home/me/src/app" }) },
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
  const alive = () => {
    try {
      process.kill(-child.pid!, 0);
      return true;
    } catch {
      return false;
    }
  };
  return { pgid: child.pid!, alive };
}

test("a copy group is stopped while its deadline lasts, and an expired or unsafe group id is left alone", async () => {
  const live = copyGroup();
  const expired = copyGroup();
  try {
    killCopyGroups([
      [live.pgid, Date.now() + 60_000],
      [expired.pgid, Date.now() - 1],
      [1, Date.now() + 60_000],
      [0, Date.now() + 60_000],
    ]);
    await pollUntil(() => !live.alive(), "the live copy group stops");
    expect(expired.alive()).toBe(true);
  } finally {
    killCopyGroups([[expired.pgid, Date.now() + 60_000]]);
  }
});

test("the next daemon stops a copy the previous daemon left running before it frees its claim", async () => {
  const copy = copyGroup();
  const dir = mkdtempSync(join(tmpdir(), "claims-"));
  writeFileSync(
    join(dir, "daemon.claims.deadbeef.json"),
    JSON.stringify({
      boot_id: "deadbeef",
      ids: [],
      groups: [[copy.pgid, Date.now() + 60_000]],
    }),
  );
  await releaseStrandedCommandClaims({}, dir, "0ff1ce");
  await pollUntil(() => !copy.alive(), "the stranded copy group stops");
});

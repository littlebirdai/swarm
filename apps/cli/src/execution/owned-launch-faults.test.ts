import { resolveOwnedCodexAccount } from "./owned-launch-env.js";
import { retireOwnedWorktrees } from "./fenced-handoff.js";
import {
  isTerminalOwnedFailure,
  reportOwnedOpenFailure,
} from "./codex-pilot-settings.js";
import { afterEach, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { until } from "../../../../tests/codex-driver-parity/peers.js";
import { MIN_PROVIDER_VERSIONS } from "@codecast/provider-adapter";
import type { StartSpec } from "@codecast/provider-contract";
import { deviceId } from "../remote/device.js";
import { strictStub } from "../test-helpers/strictStub.js";
import { OWNED_CLAUDE_PROVIDER } from "./claude-owned-profile.js";
import { fixture, item, pending } from "./codex-owned-pilot-fixture.js";
import { OwnedProfileSet, type OwnedRuntimeProfile } from "./driver.js";
import { closeOwnedPilotSession } from "./codex-pilot-cleanup.js";
import { openOwnedProvider } from "./owned-provider.js";
import * as ownedWorktree from "./owned-worktree.js";
import { resolveOwnedWorktree } from "./owned-worktree.js";

import { forceUnlockWorktree, worktreeHeld } from "./owned-worktree.js";
import {
  readWorktreeLock,
  withWorktreeLock,
  WorktreeWaitError,
  writeWorktreeLock,
} from "./worktree-lock-file.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const step of cleanup.splice(0)) step();
});

function scratch(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeRepo(): string {
  const dir = scratch("owned-faults-");
  initRepo(dir);
  return dir;
}

function initRepo(dir: string): void {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(dir, "README.md"), "hello\n");
  git("add", "README.md");
  git("commit", "-q", "-m", "init");
}

function target(
  conversationId: string,
  epoch: number,
  projectPath: string,
  worktreeName: string,
) {
  return {
    target: {
      conversationId,
      epoch,
      projectPath,
      requestedAgent: "claude" as const,
      transport: "sdk" as const,
      isolation: { isolated: true, worktreeName },
    },
  };
}

function startSpec(cwd: string): StartSpec {
  return {
    session: "faults-session",
    run: 1,
    afterSeq: 0,
    cwd,
    fencing_token: "fence",
  } as never;
}

test("a second conversation is refused while the first holds the worktree", async () => {
  const repo = makeRepo();
  await resolveOwnedWorktree(target("conv-a", 1, repo, "contended"));
  await expect(
    resolveOwnedWorktree(target("conv-b", 1, repo, "contended")),
  ).rejects.toThrow(/already in use/u);
});

test("epoch handoff: an unconfirmed stop of the current epoch blocks the successor", async () => {
  const f = fixture("receipt");
  cleanup.push(() => void f.dispose());
  const repo = f.pilotRequest.target.projectPath;
  initRepo(repo);
  for (const request of [f.pilotRequest, f.successor])
    (request.target as { isolation?: unknown }).isolation = {
      isolated: true,
      worktreeName: "handoff",
    };
  f.initial([item(f.pilotRequest)]);
  await f.runtime.start();
  await until(() => {
    try {
      f.ready(f.pilotRequest);
      return f.pilot.getProcessIds().length === 1;
    } catch {
      return false;
    }
  }, "epoch 1 is ready");
  const current = f.pilot.pilotFor(f.pilotRequest) as unknown as {
    session: {
      close(): Promise<unknown>;
      processGone(): boolean;
      terminate(): unknown;
    };
    adapter: { dispose(): Promise<void> };
  };
  spyOn(current.session, "close").mockRejectedValue(new Error("close"));
  spyOn(current.adapter, "dispose").mockRejectedValue(new Error("dispose"));
  f.successor.requiredCapabilities = f.pilotRequest.requiredCapabilities;
  const binding = f.ready(f.pilotRequest);
  const confirm = spyOn(current.session, "processGone").mockReturnValue(false);
  const kill = spyOn(current.session, "terminate").mockReturnValue(undefined);
  let elapsed = performance.now();
  const clock = spyOn(performance, "now").mockImplementation(
    () => (elapsed += 31_000),
  );
  await f.runtime.processWorkUpdate([
    {
      ...item(f.pilotRequest, binding),
      pendingEpoch: 2,
      pendingPolicy: "drain-current",
      bindings: [pending(f.pilotRequest, binding), pending(f.successor)],
    },
  ]);
  clock.mockRestore();
  confirm.mockRestore();
  kill.mockRestore();
  expect(f.logs.join("\n")).toContain("cleanup could not be confirmed");
  expect(f.pilot.getProcessIds()).toHaveLength(1);
  await expect(
    resolveOwnedWorktree(target("other", 1, repo, "handoff")),
  ).rejects.toThrow(/in use/u);
});

test("creation failure releases only the epoch that failed to create", async () => {
  const repo = makeRepo();
  const notRepo = scratch("owned-faults-plain-");
  await resolveOwnedWorktree(target("conv-a", 1, repo, "held"));
  await expect(
    resolveOwnedWorktree(target("conv-a", 2, notRepo, "other")),
  ).rejects.toThrow();
  await expect(
    resolveOwnedWorktree(target("conv-b", 1, repo, "held")),
  ).rejects.toThrow(/already in use/u);
});

test("an unresolvable git root fails by name", async () => {
  const notRepo = scratch("owned-faults-plain-");
  await expect(
    resolveOwnedWorktree(target("conv-a", 1, notRepo, "x")),
  ).rejects.toThrow(/git root/u);
});

test("unconfirmed stop keeps the worktree held for the conversation", async () => {
  const repo = makeRepo();
  await resolveOwnedWorktree(target("conv-a", 1, repo, "unconfirmed"));
  const session = strictStub("session", {
    close: async () => ({ status: "failed" as const }),
    processGone: () => false,
    terminate: () => ({ status: "failed" as const }),
  });
  const adapter = strictStub("adapter", {
    dispose: async () => {
      throw new Error("process still alive");
    },
  });
  let elapsed = performance.now();
  const clock = spyOn(performance, "now").mockImplementation(
    () => (elapsed += 31_000),
  );
  cleanup.push(() => clock.mockRestore());
  const result = await closeOwnedPilotSession({
    log: () => {},
    session: session as never,
    adapter: adapter as never,
    eventWriter: undefined,
    events: strictStub("events", { close: async () => {} }) as never,
    conversationId: "conv-a",
    promptCards: strictStub("promptCards", {
      closeAll: async () => {},
    }) as never,
    syncService: undefined as never,
    delivery: strictStub("delivery", {
      clearImages: async () => {},
    }) as never,
  });
  expect(result.stopped).toBe(false);
  await expect(
    resolveOwnedWorktree(target("conv-b", 1, repo, "unconfirmed")),
  ).rejects.toThrow(/already in use/u);
});

function caseInsensitive(dir: string): boolean {
  const upper = dir.toUpperCase();
  if (upper === dir) return false;
  try {
    return realpathSync(upper) === realpathSync(dir);
  } catch {
    return false;
  }
}

function lockKey(worktree: string): string {
  const real = realpathSync(worktree);
  return caseInsensitive(real) ? real.toLowerCase() : real;
}

function lockPath(repo: string, worktree: string): string {
  const common = execFileSync("git", ["rev-parse", "--git-common-dir"], {
    cwd: repo,
    encoding: "utf8",
  }).trim();
  const key = createHash("sha256").update(lockKey(worktree)).digest("hex");
  return join(resolve(repo, common), "codecast-locks", `${key}.json`);
}

function osBootId(): string {
  if (process.platform === "linux")
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const boottime = execFileSync("sysctl", ["-n", "kern.boottime"], {
    encoding: "utf8",
  });
  return /sec = (\d+)/u.exec(boottime)![1]!;
}

function processStart(pid: number): string {
  if (process.platform === "linux")
    return readFileSync(`/proc/${pid}/stat`, "utf8")
      .slice(readFileSync(`/proc/${pid}/stat`, "utf8").lastIndexOf(")") + 2)
      .split(" ")[19]!;
  return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
  }).trim();
}

test("a held worktree has an on-disk lock that names its holder", async () => {
  const repo = makeRepo();
  const resolved = await resolveOwnedWorktree(
    target("conv-crash", 1, repo, "crash"),
  );
  const lock = JSON.parse(readFileSync(lockPath(repo, resolved.cwd), "utf8"));
  expect(lock).toMatchObject({
    path: lockKey(resolved.cwd),
    phase: "held",
    conversationId: "conv-crash",
    maxEpoch: 1,
    deviceId: deviceId(),
    osBootId: osBootId(),
    generation: expect.any(Number),
    epochs: [expect.objectContaining({ epoch: 1 })],
  });
});

test("daemon crash: a lock from the previous boot with a live process is held while reconciliation stops it", async () => {
  const repo = makeRepo();
  const worktree = join(repo, ".codecast", "worktrees", "survivor");
  execFileSync(
    "git",
    ["worktree", "add", "-q", "-b", "codecast/survivor", worktree],
    { cwd: repo },
  );
  const child = Bun.spawn(["sleep", "30"], { detached: true });
  cleanup.push(() => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  });
  const path = lockPath(repo, worktree);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      path: lockKey(worktree),
      phase: "held",
      conversationId: "conv-crash",
      holder: "conversation",
      epochs: [{ epoch: 1, pid: child.pid, pidStart: processStart(child.pid) }],
      maxEpoch: 1,
      deviceId: deviceId(),
      osBootId: osBootId(),
      bootId: "previous-boot",
      generation: 1,
    }),
  );
  const reconcile = (ownedWorktree as Record<string, unknown>)
    .reconcileOwnedWorktreeLocks as
    | ((roots: readonly string[]) => Promise<void>)
    | undefined;
  expect(reconcile).toBeFunction();
  await reconcile!([repo]);
  await expect(
    resolveOwnedWorktree(target("conv-b", 1, repo, "survivor")),
  ).rejects.toThrow(/being reconciled/u);
  await child.exited;
  await until(
    () => !existsSync(path),
    "the lock is released once the process is gone",
  );
});

test("owned Claude exposes processGone and its pid for stop confirmation", async () => {
  const dir = scratch("owned-faults-claude-");
  const fake = resolve(import.meta.dir, "../test-helpers/fake-owned-claude.ts");
  const opened = await openOwnedProvider(
    undefined,
    {
      provider: OWNED_CLAUDE_PROVIDER,
      command: () => [process.execPath, fake],
      retainRaw: () => {},
      receiptJournal: undefined,
      env: { FAKE_CLAUDE_DIR: dir },
    },
    startSpec(dir),
    AbortSignal.timeout(10_000),
  );
  cleanup.push(() => void opened.adapter.dispose());
  expect(typeof opened.session.processGone).toBe("function");
  expect(typeof opened.session.getProcessId).toBe("function");
});

test("a polluted daemon env never reaches the owned provider child", async () => {
  const dir = scratch("owned-faults-env-");
  const dump = join(dir, "env");
  const accountHome = join(dir, "codex-account");
  mkdirSync(accountHome);
  writeFileSync(
    join(accountHome, "auth.json"),
    JSON.stringify({ tokens: { account_id: "fixture-account" } }),
  );
  const polluted = {
    AWS_ACCESS_KEY_ID: "leak",
    AWS_PROFILE: "leak",
    ANTHROPIC_BEDROCK_BASE_URL: "leak",
    ANTHROPIC_VERTEX_PROJECT_ID: "leak",
    ANTHROPIC_FOUNDRY_RESOURCE: "leak",
    CLAUDE_CODE_USE_BEDROCK: "1",
    GOOGLE_APPLICATION_CREDENTIALS: "leak",
    GOOGLE_CLOUD_PROJECT: "leak",
    CLOUD_ML_REGION: "leak",
    AZURE_OPENAI_API_KEY: "leak",
    ANTHROPIC_CUSTOM_HEADERS: "leak",
    ANTHROPIC_MODEL: "leak",
    ANTHROPIC_BASE_URL: "leak",
    ANTHROPIC_API_KEY: "leak",
    CLAUDE_CODE_OAUTH_TOKEN: "leak",
    CLAUDE_CONFIG_DIR: "leak",
    CLAUDE_SECURESTORAGE_CONFIG_DIR: "leak",
    OPENAI_API_KEY: "leak",
    OPENAI_BASE_URL: "leak",
    OPENAI_ORG_ID: "leak",
    CODEX_HOME: "leak",
  };
  const injected = { ...polluted, HTTPS_PROXY: "http://proxy" };
  const saved = Object.fromEntries(
    Object.keys(injected).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, injected);
  cleanup.push(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  await openOwnedProvider(
    undefined,
    {
      provider: { agent: "codex", version: MIN_PROVIDER_VERSIONS.codex },
      command: () => ["/bin/sh", "-c", `env > '${dump}'; exit 3`],
      retainRaw: () => {},
      receiptJournal: undefined,
      account: { agent: "codex", home: accountHome },
    },
    startSpec(dir),
    AbortSignal.timeout(10_000),
  ).catch(() => undefined);
  const childEnv = Object.fromEntries(
    readFileSync(dump, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf("=")), line]),
  );
  expect(childEnv.HTTPS_PROXY).toBe("HTTPS_PROXY=http://proxy");
  expect(childEnv.CODEX_HOME).toBe(`CODEX_HOME=${accountHome}`);
  expect(
    Object.keys(polluted).filter(
      (key) => key !== "CODEX_HOME" && key in childEnv,
    ),
  ).toEqual([]);
});

function failingClaudeSet(onProbe: () => void) {
  let attempts = 0;
  const set = new OwnedProfileSet(
    [],
    async () => [
      strictStub<OwnedRuntimeProfile>("claude profile", {
        agent: "claude",
        versionStamp: undefined,
        provider: OWNED_CLAUDE_PROVIDER,
        checkVersion: async () => {
          attempts += 1;
          onProbe();
          return { status: "failed", reason: "timeout" };
        },
      }),
    ],
    () => {},
  );
  return { set, attempts: () => attempts };
}

function clocks() {
  const wall = spyOn(Date, "now");
  const mono = spyOn(performance, "now");
  cleanup.push(() => {
    wall.mockRestore();
    mono.mockRestore();
  });
  return (wallMs: number, monoMs: number) => {
    wall.mockReturnValue(wallMs);
    mono.mockReturnValue(monoMs);
  };
}

test("a slow failed probe measures its backoff from settlement", async () => {
  const at = clocks();
  const probe = failingClaudeSet(() => at(11_000, 11_000));
  at(1_000, 1_000);
  await probe.set.checkVersions();
  at(15_999, 15_999);
  await probe.set.checkVersions();
  expect(probe.attempts()).toBe(1);
});

test("the retry backoff follows the monotonic clock when the wall clock moves back", async () => {
  const at = clocks();
  const probe = failingClaudeSet(() => {});
  at(10_000_000, 0);
  await probe.set.checkVersions();
  at(10_000_000 - 3_600_000, 6_000);
  await probe.set.checkVersions();
  expect(probe.attempts()).toBe(2);
});

test("corrupt worktree locks block claims and reapers until an operator forces unlock", async () => {
  const repo = makeRepo();
  const request = target("corrupt", 1, repo, "corrupt");
  const worktree = await resolveOwnedWorktree(request);
  const file = lockPath(repo, worktree.cwd);
  writeFileSync(file, "{");
  expect(worktreeHeld(worktree.cwd)).toBe(true);
  await expect(
    resolveOwnedWorktree(target("other", 1, repo, "corrupt")),
  ).rejects.toThrow("cannot be read");
  await forceUnlockWorktree(repo, "corrupt", false);
  expect(existsSync(file)).toBe(true);
  await forceUnlockWorktree(repo, "corrupt", true);
  expect(worktreeHeld(worktree.cwd)).toBe(false);
  expect(existsSync(worktree.cwd)).toBe(true);
});

test("a stale generation cannot overwrite a held lock", async () => {
  const repo = makeRepo();
  const tree = await resolveOwnedWorktree(target("cas-holder", 1, repo, "cas"));
  const file = lockPath(repo, tree.cwd);
  const first = readWorktreeLock(file)!;
  await withWorktreeLock(file, "cas", () => {
    expect(writeWorktreeLock(file, first, first, first.bootId)).toBe(true);
    expect(writeWorktreeLock(file, first, undefined, first.bootId)).toBe(false);
    const later = readWorktreeLock(file)!;
    expect(writeWorktreeLock(file, later, undefined, "old-boot")).toBe(false);
    expect(later.generation).toBe(first.generation + 1);
  });
});

test("a foreign holder cannot be changed by boot reconciliation", async () => {
  const repo = makeRepo();
  const tree = await resolveOwnedWorktree(
    target("foreign-holder", 1, repo, "foreign"),
  );
  const file = lockPath(repo, tree.cwd);
  const lock = readWorktreeLock(file)!;
  writeFileSync(file, JSON.stringify({ ...lock, deviceId: "another-device" }));
  await ownedWorktree.reconcileOwnedWorktreeLocks([repo], "other-boot");
  await expect(
    resolveOwnedWorktree(target("other", 1, repo, "foreign")),
  ).rejects.toThrow("in use on device another-device");
  expect(readWorktreeLock(file)?.generation).toBe(lock.generation);
});

test("a live CLI holder transfers to the current boot and can still release its claim", async () => {
  const repo = makeRepo();
  const name = "Cli-Worktree";
  const cwd = join(repo, ".codecast", "worktrees", name);
  execFileSync("git", ["worktree", "add", "-q", "--detach", cwd], {
    cwd: repo,
  });
  const file = lockPath(repo, cwd);
  await ownedWorktree.withCliWorktreeClaim(repo, name, async (holder) => {
    expect(readWorktreeLock(file)).toMatchObject({
      holder: "cli",
      conversationId: holder,
    });
    await ownedWorktree.reconcileOwnedWorktreeLocks([repo], "current-cli-boot");
    await ownedWorktree.worktreeReconciliationDone();
    expect(readWorktreeLock(file)).toMatchObject({
      bootId: "current-cli-boot",
      conversationId: holder,
    });
  });
  expect(existsSync(file)).toBe(false);
  expect(existsSync(cwd)).toBe(true);
});

test("reconciliation unlocks the real-cased git directory from its canonical key", async () => {
  const repo = makeRepo();
  const tree = await resolveOwnedWorktree(
    target("mixed-case", 1, repo, "Mixed-Case"),
  );
  const file = lockPath(repo, tree.cwd);
  const row = readWorktreeLock(file)!;
  if (caseInsensitive(tree.cwd)) expect(row.path).not.toBe(tree.cwd);
  const gitList = () =>
    execFileSync("git", ["worktree", "list", "--porcelain"], {
      cwd: repo,
      encoding: "utf8",
    });
  expect(gitList()).toContain("locked codecast mixed-case");
  await ownedWorktree.reconcileOwnedWorktreeLocks([repo], "new-case-boot");
  await ownedWorktree.worktreeReconciliationDone();
  expect(gitList()).not.toContain("locked codecast mixed-case");
  expect(existsSync(file)).toBe(false);
});

test("a checkout-less live epoch fences another epoch and preserves its stuck error", async () => {
  const dir = scratch("owned-process-registry-");
  await ownedWorktree.reconcileOwnedWorktreeLocks([], "registry-boot", dir);
  const child = Bun.spawn(["sleep", "30"], { detached: true });
  try {
    await ownedWorktree.prepareOwnedProcess("main-checkout", 1);
    await ownedWorktree.recordOwnedWorktreeProcess(
      "main-checkout",
      1,
      child.pid,
    );
    const error = await ownedWorktree
      .prepareOwnedProcess("main-checkout", 2)
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(WorktreeWaitError);
    expect(isTerminalOwnedFailure(error)).toBe(false);
    const report = spyOn(
      { setSessionError: async () => {} },
      "setSessionError",
    );
    const display = { syncService: { setSessionError: report } } as never;
    {
      await reportOwnedOpenFailure(
        display,
        () => {},
        {
          conversationId: "main-checkout",
          runtimeId: "test-run",
          epoch: 1,
        } as never,
        error,
      );
      expect(report).not.toHaveBeenCalled();
    }
    await expect(
      ownedWorktree.prepareOwnedProcess("main-checkout", 1),
    ).rejects.toThrow("previous run still stopping");
  } finally {
    process.kill(-child.pid, "SIGKILL");
    await child.exited;
    await ownedWorktree.releaseOwnedWorktreeOccupancy("main-checkout", 1);
    await ownedWorktree.reconcileOwnedWorktreeLocks([], "after-registry");
  }
});

test.each(["removed", "kept"] as const)(
  "retirement confirms a %s worktree after stopping the child and skips a revived run",
  async (result) => {
    const repo = makeRepo();
    execFileSync("git", ["branch", "-M", "main"], { cwd: repo });
    execFileSync("git", ["remote", "add", "origin", repo], { cwd: repo });
    execFileSync("git", ["fetch", "-q", "origin", "main"], { cwd: repo });
    const name = "retire-fixture";
    const cwd = join(repo, ".codecast", "worktrees", name);
    execFileSync(
      "git",
      ["worktree", "add", "-q", "-b", `codecast/${name}`, cwd],
      { cwd: repo },
    );
    if (result === "kept")
      writeFileSync(join(cwd, "README.md"), "local edits\n");
    const actions: string[] = [];
    const options = {
      machine: "machine",
      boot: "boot",
      log: (message: string) => actions.push(message),
      retirements: [
        {
          id: "retirement",
          conversationId: "retire-fixture",
          projectPath: repo,
          worktreePath: cwd,
          worktreeName: name,
          epoch: 1,
        },
      ],
      edge: async () => {
        expect(existsSync(cwd)).toBe(result === "kept");
        expect(worktreeHeld(cwd)).toBe(false);
        actions.push("confirm");
      },
    };
    await retireOwnedWorktrees({
      ...options,
      work: [
        {
          conversationId: "retire-fixture",
          bindings: [{ state: "ready" }],
        },
      ] as never,
    });
    expect(actions).toEqual([]);
    await retireOwnedWorktrees({ ...options, work: [] });
    expect(actions).toEqual(["confirm"]);
  },
);

test.each(["creating", "retiring"] as const)(
  "a claim waits for the same conversation's %s lock",
  async (phase) => {
    const repo = makeRepo();
    const tree = await resolveOwnedWorktree(
      target("transient", 1, repo, "phase"),
    );
    const file = lockPath(repo, tree.cwd);
    const row = readWorktreeLock(file)!;
    writeFileSync(
      file,
      JSON.stringify({
        ...row,
        phase,
        epochs: phase === "retiring" ? [] : row.epochs,
      }),
    );
    const err = await resolveOwnedWorktree(
      target("transient", 2, repo, "phase"),
    ).catch((error: unknown) => error);
    expect(err).toBeInstanceOf(WorktreeWaitError);
    expect((err as Error).message).toContain(
      phase === "creating" ? "being created" : "being removed",
    );
    expect(readWorktreeLock(file)).toMatchObject({ phase, maxEpoch: 1 });
  },
);

test("an owned Codex resume uses its pinned account while the active account changes", async () => {
  const dir = scratch("owned-pin-");
  const oldDir = process.env.CODECAST_DIR;
  const oldHome = process.env.HOME;
  process.env.CODECAST_DIR = dir;
  process.env.HOME = dir;
  cleanup.push(() => {
    if (oldDir === undefined) delete process.env.CODECAST_DIR;
    else process.env.CODECAST_DIR = oldDir;
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
  });
  const pinned = join(dir, "codex-accounts", "pinned");
  const active = join(dir, ".codex");
  mkdirSync(pinned, { recursive: true });
  mkdirSync(active, { recursive: true });
  const auth = (account_id: string) =>
    JSON.stringify({ tokens: { account_id, refresh_token: "fixture-token" } });
  writeFileSync(
    join(dir, "codex-accounts.json"),
    JSON.stringify({ profiles: { pinned: { account_id: "pin-id" } } }),
  );
  writeFileSync(join(active, "auth.json"), auth("other-account"));
  const request = {
    target: { isolation: { codexAccount: "pinned" } },
  } as never;
  expect(() => resolveOwnedCodexAccount(request)).toThrow(
    "Codex account pinned needs a new sign-in",
  );
  writeFileSync(join(pinned, "auth.json"), auth("pin-id"));
  const account = resolveOwnedCodexAccount(request);
  writeFileSync(join(active, "auth.json"), auth("different-account"));
  const dump = join(dir, "resolved-home");
  await openOwnedProvider(
    undefined,
    {
      provider: { agent: "codex", version: MIN_PROVIDER_VERSIONS.codex },
      command: () => [
        "/bin/sh",
        "-c",
        `printf '%s' "$CODEX_HOME" > '${dump}'; exit 3`,
      ],
      retainRaw: () => {},
      receiptJournal: undefined,
      account,
    },
    startSpec(dir),
    AbortSignal.timeout(3_000),
  ).catch(() => undefined);
  expect(readFileSync(dump, "utf8")).toBe(pinned);
});

test("the work feed dropping a conversation closes its pilot once through reconciliation", async () => {
  const f = fixture("receipt");
  try {
    f.initial([item(f.pilotRequest)]);
    await f.runtime.start();
    const subscription = f.workSubscription();
    subscription.onUpdate([]);
    await until(
      () => f.releasedSessions.includes("pilot"),
      "work feed closes the pilot",
    );
    subscription.onUpdate([]);
    expect(f.releasedSessions.filter((id) => id === "pilot")).toEqual([
      "pilot",
    ]);
  } finally {
    await f.dispose();
  }
});

test("retirement keeps a lock held by another session and retries after release", async () => {
  const repo = makeRepo();
  const name = "other-holder";
  const tree = await resolveOwnedWorktree(
    target("other-session", 1, repo, name),
  );
  const file = lockPath(repo, tree.cwd);
  const before = readWorktreeLock(file);
  const confirmations: string[] = [];
  const args = {
    machine: "machine",
    boot: "boot",
    work: [],
    log: () => {},
    edge: async (operation: string) => {
      confirmations.push(operation);
    },
    retirements: [
      {
        id: "retry-retire",
        conversationId: "old-session",
        projectPath: repo,
        worktreePath: tree.cwd,
        worktreeName: name,
        epoch: 1,
      },
    ],
  };
  expect(await retireOwnedWorktrees(args)).toBe(false);
  expect(readWorktreeLock(file)).toEqual(before);
  expect(confirmations).toEqual([]);
  await ownedWorktree.releaseOwnedWorktreeOccupancy("other-session", 1);
  writeFileSync(join(tree.cwd, "README.md"), "keep these edits\n");
  expect(await retireOwnedWorktrees(args)).toBe(true);
  expect(confirmations).toEqual(["worktree-retirement.confirm"]);
  expect(existsSync(tree.cwd)).toBe(true);
});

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
import { strictStub } from "../test-helpers/strictStub.js";
import { OWNED_CLAUDE_PROVIDER } from "./claude-owned-profile.js";
import { fixture, item, pending } from "./codex-owned-pilot-fixture.js";
import { OwnedProfileSet, type OwnedRuntimeProfile } from "./driver.js";
import {
  closeOwnedPilotSession,
  openOwnedProvider,
} from "./codex-pilot-cleanup.js";
import {
  releaseOwnedWorktreeOccupancy,
  resolveOwnedWorktree,
} from "./owned-worktree.js";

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

test.failing(
  "epoch handoff: an unconfirmed stop of the current epoch keeps the worktree when the successor closes",
  async () => {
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
      session: { close(): Promise<unknown> };
      adapter: { dispose(): Promise<void> };
    };
    spyOn(current.session, "close").mockRejectedValue(new Error("close"));
    spyOn(current.adapter, "dispose").mockRejectedValue(new Error("dispose"));
    f.successor.requiredCapabilities = f.pilotRequest.requiredCapabilities;
    const binding = f.ready(f.pilotRequest);
    await f.runtime.processWorkUpdate([
      {
        ...item(f.pilotRequest, binding),
        pendingEpoch: 2,
        pendingPolicy: "drain-current",
        bindings: [pending(f.pilotRequest, binding), pending(f.successor)],
      },
    ]);
    expect(f.logs.join("\n")).toContain("cleanup could not be confirmed");
    expect(f.pilot.getProcessIds()).toHaveLength(1);
    await expect(
      resolveOwnedWorktree(target("other", 1, repo, "handoff")),
    ).rejects.toThrow(/in use/u);
  },
);

test.failing(
  "creation failure releases only the epoch that failed to create",
  async () => {
    const repo = makeRepo();
    const notRepo = scratch("owned-faults-plain-");
    await resolveOwnedWorktree(target("conv-a", 1, repo, "held"));
    await expect(
      resolveOwnedWorktree(target("conv-a", 2, notRepo, "other")),
    ).rejects.toThrow();
    await expect(
      resolveOwnedWorktree(target("conv-b", 1, repo, "held")),
    ).rejects.toThrow(/already in use/u);
  },
);

test.failing("an unresolvable git root fails by name", async () => {
  const notRepo = scratch("owned-faults-plain-");
  await expect(
    resolveOwnedWorktree(target("conv-a", 1, notRepo, "x")),
  ).rejects.toThrow(/git root/u);
});

test.failing(
  "unconfirmed stop keeps the worktree held for the conversation",
  async () => {
    const repo = makeRepo();
    await resolveOwnedWorktree(target("conv-a", 1, repo, "unconfirmed"));
    const session = strictStub("session", {
      close: async () => ({ status: "failed" as const }),
    });
    const adapter = strictStub("adapter", {
      dispose: async () => {
        throw new Error("process still alive");
      },
    });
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
  },
);

function lockPath(repo: string, worktree: string): string {
  const common = execFileSync("git", ["rev-parse", "--git-common-dir"], {
    cwd: repo,
    encoding: "utf8",
  }).trim();
  const key = createHash("sha256").update(realpathSync(worktree)).digest("hex");
  return join(resolve(repo, common), "codecast-locks", `${key}.json`);
}

test.failing(
  "a held worktree has an on-disk lock that names its holder",
  async () => {
    const repo = makeRepo();
    const resolved = await resolveOwnedWorktree(
      target("conv-crash", 1, repo, "crash"),
    );
    const lock = JSON.parse(readFileSync(lockPath(repo, resolved.cwd), "utf8"));
    expect(lock).toMatchObject({
      path: realpathSync(resolved.cwd),
      phase: "held",
      conversationId: "conv-crash",
      maxEpoch: 1,
      epochs: [expect.objectContaining({ epoch: 1 })],
    });
    expect(typeof lock.deviceId).toBe("string");
    expect(typeof lock.osBootId).toBe("string");
    expect(typeof lock.generation).toBe("number");
  },
);

test.failing(
  "daemon crash: a lock left by the previous boot with a live process refuses another conversation",
  async () => {
    const repo = makeRepo();
    const resolved = await resolveOwnedWorktree(
      target("conv-crash", 1, repo, "survivor"),
    );
    const child = Bun.spawn(["sleep", "30"], { detached: true });
    cleanup.push(() => process.kill(-child.pid, "SIGKILL"));
    const path = lockPath(repo, resolved.cwd);
    mkdirSync(dirname(path), { recursive: true });
    const existing = existsSync(path)
      ? JSON.parse(readFileSync(path, "utf8"))
      : {};
    writeFileSync(
      path,
      JSON.stringify({
        ...existing,
        path: realpathSync(resolved.cwd),
        phase: "held",
        conversationId: "conv-crash",
        maxEpoch: 1,
        bootId: "previous-boot",
        epochs: [{ epoch: 1, pid: child.pid }],
      }),
    );
    releaseOwnedWorktreeOccupancy("conv-crash");
    await expect(
      resolveOwnedWorktree(target("conv-b", 1, repo, "survivor")),
    ).rejects.toThrow(/in use/u);
  },
);

test.failing(
  "owned Claude exposes processGone and its pid for stop confirmation",
  async () => {
    const dir = scratch("owned-faults-claude-");
    const fake = resolve(
      import.meta.dir,
      "../test-helpers/fake-owned-claude.ts",
    );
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
  },
);

test.failing(
  "a polluted daemon env never reaches the owned provider child",
  async () => {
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
        env: { CODEX_HOME: accountHome },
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
  },
);

function failingClaudeSet(onProbe: () => void) {
  let attempts = 0;
  const set = new OwnedProfileSet(
    [],
    async () => [
      strictStub<OwnedRuntimeProfile>("claude profile", {
        agent: "claude",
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

test.failing(
  "a slow failed probe measures its backoff from settlement",
  async () => {
    const at = clocks();
    const probe = failingClaudeSet(() => at(11_000, 11_000));
    at(1_000, 1_000);
    await probe.set.checkVersions();
    at(15_999, 15_999);
    await probe.set.checkVersions();
    expect(probe.attempts()).toBe(1);
  },
);

test.failing(
  "the retry backoff follows the monotonic clock when the wall clock moves back",
  async () => {
    const at = clocks();
    const probe = failingClaudeSet(() => {});
    at(10_000_000, 0);
    await probe.set.checkVersions();
    at(10_000_000 - 3_600_000, 6_000);
    await probe.set.checkVersions();
    expect(probe.attempts()).toBe(2);
  },
);

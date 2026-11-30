import { afterEach, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MIN_PROVIDER_VERSIONS } from "@codecast/provider-adapter";
import type { StartSpec } from "@codecast/provider-contract";
import { strictStub } from "../test-helpers/strictStub.js";
import { OWNED_CLAUDE_PROVIDER } from "./claude-owned-profile.js";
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
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(dir, "README.md"), "hello\n");
  git("add", "README.md");
  git("commit", "-q", "-m", "init");
  return dir;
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
  "epoch handoff: closing the unclaimed successor keeps the live epoch's claim",
  async () => {
    const repo = makeRepo();
    await resolveOwnedWorktree(target("conv-a", 1, repo, "handoff"));
    await resolveOwnedWorktree(target("conv-a", 2, repo, "handoff"));
    releaseOwnedWorktreeOccupancy("conv-a");
    await expect(
      resolveOwnedWorktree(target("conv-b", 1, repo, "handoff")),
    ).rejects.toThrow(/already in use/u);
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

test.failing(
  "daemon crash: the held worktree carries an on-disk lock naming its holder",
  async () => {
    const repo = makeRepo();
    const resolved = await resolveOwnedWorktree(
      target("conv-crash", 1, repo, "crash"),
    );
    const child = Bun.spawn(["sleep", "30"], { detached: true });
    cleanup.push(() => process.kill(-child.pid, "SIGKILL"));
    expect(() => process.kill(child.pid, 0)).not.toThrow();
    const porcelain = execFileSync("git", ["worktree", "list", "--porcelain"], {
      cwd: repo,
      encoding: "utf8",
    });
    const entry = porcelain
      .split("\n\n")
      .find((block) => block.includes(`worktree ${resolved.cwd}`));
    expect(entry).toMatch(/locked .*conv-crash/u);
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
    const saved = Object.fromEntries(
      Object.keys(polluted).map((key) => [key, process.env[key]]),
    );
    Object.assign(process.env, polluted, { HTTPS_PROXY: "http://proxy" });
    cleanup.push(() => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      delete process.env.HTTPS_PROXY;
    });
    await openOwnedProvider(
      undefined,
      {
        provider: { agent: "codex", version: MIN_PROVIDER_VERSIONS.codex },
        command: () => ["/bin/sh", "-c", `env > '${dump}'; exit 3`],
        retainRaw: () => {},
        receiptJournal: undefined,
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
    expect(childEnv.HTTPS_PROXY).toBeDefined();
    expect(Object.keys(polluted).filter((key) => key in childEnv)).toEqual([]);
  },
);

test.failing(
  "a slow failed probe measures its backoff from settlement",
  async () => {
    let attempts = 0;
    let settleAt = 0;
    const clock = spyOn(Date, "now");
    cleanup.push(() => clock.mockRestore());
    const set = new OwnedProfileSet(
      [],
      async () => [
        strictStub<OwnedRuntimeProfile>("claude profile", {
          agent: "claude",
          provider: OWNED_CLAUDE_PROVIDER,
          checkVersion: async () => {
            attempts += 1;
            clock.mockReturnValue(settleAt);
            return { status: "failed", reason: "timeout" };
          },
        }),
      ],
      () => {},
    );
    settleAt = 11_000;
    await set.checkVersions(1_000);
    await set.checkVersions(settleAt + 4_999);
    expect(attempts).toBe(1);
  },
);

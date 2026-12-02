import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  assertSafeToStartLocalConvex,
  cleanConvexEnv,
  createShutdownGuard,
  runCleanupSteps,
  startLocalE2eStack,
  waitUntil,
} from "./local-stack.ts";
import { buildIsolatedDaemonEnv } from "./isolated-daemon-env.ts";

describe("local E2E harness deployment safety guards", () => {
  test("refuses before spawning when CONVEX_SELF_HOSTED_URL or CONVEX_SELF_HOSTED_ADMIN_KEY is set", async () => {
    const serverDir = mkdtempSync(join(tmpdir(), "swarm-e2e-guard-"));
    try {
      await expect(
        startLocalE2eStack({
          serverDir,
          callerEnv: {
            PATH: "",
            CONVEX_SELF_HOSTED_URL: "https://prod.example.com",
            CONVEX_SELF_HOSTED_ADMIN_KEY: "admin-secret",
          },
        }),
      ).rejects.toThrow(/CONVEX_SELF_HOSTED_URL/);

      await expect(
        startLocalE2eStack({
          serverDir,
          callerEnv: {
            PATH: "",
            CONVEX_SELF_HOSTED_ADMIN_KEY: "admin-secret",
          },
        }),
      ).rejects.toThrow(/CONVEX_SELF_HOSTED_ADMIN_KEY/);
    } finally {
      rmSync(serverDir, { recursive: true, force: true });
    }
  });

  test("refuses before spawning when CONVEX_DEPLOY_KEY or non-anonymous CONVEX_DEPLOYMENT is set", async () => {
    const serverDir = mkdtempSync(join(tmpdir(), "swarm-e2e-guard-"));
    try {
      await expect(
        startLocalE2eStack({
          serverDir,
          callerEnv: {
            PATH: "",
            CONVEX_DEPLOY_KEY: "prod:demo|secret",
          },
        }),
      ).rejects.toThrow(/CONVEX_DEPLOY_KEY/);

      await expect(
        startLocalE2eStack({
          serverDir,
          callerEnv: {
            PATH: "",
            CONVEX_DEPLOYMENT: "prod:demo-123",
          },
        }),
      ).rejects.toThrow(/CONVEX_DEPLOYMENT/);
    } finally {
      rmSync(serverDir, { recursive: true, force: true });
    }
  });

  test("refuses when server .env or .env.local contains non-local deployment settings", () => {
    const serverDir = mkdtempSync(join(tmpdir(), "swarm-e2e-guard-"));
    try {
      writeFileSync(
        join(serverDir, ".env.local"),
        "CONVEX_SELF_HOSTED_URL=https://prod.example.com\n",
      );
      expect(() => assertSafeToStartLocalConvex({}, serverDir)).toThrow(
        /CONVEX_SELF_HOSTED_URL/,
      );
    } finally {
      rmSync(serverDir, { recursive: true, force: true });
    }
  });

  test("cleanConvexEnv strips all cloud and self-hosted deployment variables", () => {
    const cleaned = cleanConvexEnv({
      PATH: "/usr/bin",
      CONVEX_SELF_HOSTED_URL: "https://prod.example.com",
      CONVEX_SELF_HOSTED_ADMIN_KEY: "admin-secret",
      CONVEX_DEPLOY_KEY: "prod:demo|secret",
      CONVEX_DEPLOYMENT: "prod:demo",
      CONVEX_URL: "https://demo.convex.cloud",
      CONVEX_SITE_URL: "https://demo.convex.site",
    });
    expect(cleaned.CONVEX_AGENT_MODE).toBe("anonymous");
    expect(cleaned.CONVEX_SELF_HOSTED_URL).toBeUndefined();
    expect(cleaned.CONVEX_SELF_HOSTED_ADMIN_KEY).toBeUndefined();
    expect(cleaned.CONVEX_DEPLOY_KEY).toBeUndefined();
    expect(cleaned.CONVEX_DEPLOYMENT).toBeUndefined();
    expect(cleaned.CONVEX_URL).toBeUndefined();
    expect(cleaned.CONVEX_SITE_URL).toBeUndefined();
  });
});

describe("shutdown guard signal handling", () => {
  test("memoizes one in-flight stop promise and keeps onExit armed until cleanup completes", async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    const guard = createShutdownGuard({
      stopAsync: async () => {
        calls++;
        await gate;
      },
      cleanupSync: () => {},
      exit: () => {},
    });

    const first = guard.stop();
    const second = guard.stop();
    expect(second).toBe(first);
    expect(guard.isCleanedUp()).toBe(false);
    release();
    await Promise.all([first, second]);
    expect(calls).toBe(1);
    expect(guard.isCleanedUp()).toBe(true);
  });

  test("awaits slow async cleanup before exiting when SIGINT arrives", async () => {
    const dir = mkdtempSync(join(tmpdir(), "swarm-e2e-sigint-"));
    const marker = join(dir, "cleaned");
    const modulePath = resolve(import.meta.dir, "local-stack.ts");
    const script = [
      `import { writeFileSync } from "node:fs";`,
      `import { createShutdownGuard } from ${JSON.stringify(modulePath)};`,
      `const guard = createShutdownGuard({`,
      `  stopAsync: async () => {`,
      `    await Bun.sleep(250);`,
      `    writeFileSync(${JSON.stringify(marker)}, "async");`,
      `  },`,
      `  cleanupSync: () => {`,
      `    writeFileSync(${JSON.stringify(marker)}, "sync");`,
      `  },`,
      `});`,
      `process.stdout.write("READY\\n");`,
      `await new Promise(() => {});`,
    ].join("\n");

    try {
      const child = spawn("bun", ["-e", script], {
        stdio: ["ignore", "pipe", "pipe"],
      });

      await new Promise<void>((done, reject) => {
        let buf = "";
        child.stdout.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          if (buf.includes("READY")) done();
        });
        child.once("exit", (code) => {
          reject(new Error(`Child exited before READY (${code})`));
        });
      });

      const exitCode = new Promise<number | null>((done) => {
        child.once("exit", (code) => done(code));
      });

      child.kill("SIGINT");
      await Bun.sleep(50);
      child.kill("SIGINT");

      const code = await exitCode;
      expect(code).toBe(130);
      expect(existsSync(marker)).toBe(true);
      expect(readFileSync(marker, "utf8")).toBe("async");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("isolated daemon environment", () => {
  const paths = {
    homeDir: "/tmp/e2e/home",
    configDir: "/tmp/e2e/codecast",
    fakeClaudeDir: "/tmp/e2e/fake-claude",
    fakeCodexDir: "/tmp/e2e/fake-codex",
    tmuxTmpDir: "/tmp/e2e/tmux",
    binDir: "/tmp/e2e/bin",
    convexUrl: "http://127.0.0.1:3210",
    siteUrl: "http://127.0.0.1:3211",
  };

  test("drops host routing and points every location at the run directory", () => {
    const env = buildIsolatedDaemonEnv(
      {
        PATH: "/usr/bin",
        LANG: "en_US.UTF-8",
        TMUX: "/private/tmp/tmux-501/default,123,0",
        TMUX_PANE: "%4",
        XDG_CONFIG_HOME: "/Users/alice/.config",
        XDG_DATA_HOME: "/Users/alice/.local/share",
        XDG_CACHE_HOME: "/Users/alice/.cache",
        CODEX_HOME: "/Users/alice/.codex",
        CODECAST_CONVERSATION_ID: "host-session",
        CLAUDE_CODE_ENTRYPOINT: "cli",
        ANTHROPIC_API_KEY: "host-key",
        CONVEX_URL: "https://prod.example.com",
        CONVEX_DEPLOYMENT: "prod:real",
        CONVEX_DEPLOY_KEY: "deploy-secret",
      },
      paths,
    );
    for (const key of [
      "TMUX",
      "TMUX_PANE",
      "XDG_CONFIG_HOME",
      "XDG_DATA_HOME",
      "XDG_CACHE_HOME",
      "CODEX_HOME",
      "CODECAST_CONVERSATION_ID",
      "CLAUDE_CODE_ENTRYPOINT",
      "ANTHROPIC_API_KEY",
      "CONVEX_DEPLOYMENT",
      "CONVEX_DEPLOY_KEY",
    ]) {
      expect(env[key], key).toBeUndefined();
    }
    expect(env).toMatchObject({
      LANG: "en_US.UTF-8",
      HOME: paths.homeDir,
      CODECAST_DIR: paths.configDir,
      CODECAST_LOCAL_ONLY: "1",
      CLAUDE_CONFIG_DIR: paths.fakeClaudeDir,
      TMUX_TMPDIR: paths.tmuxTmpDir,
      CC_ACCOUNTS_FORCE_FILE: "1",
      CONVEX_URL: paths.convexUrl,
      CONVEX_SITE_URL: paths.siteUrl,
      PATH: `${paths.binDir}:/usr/bin`,
    });
  });
});

describe("cleanup and readiness", () => {
  test("runs every cleanup step when an earlier step throws", () => {
    const ran: string[] = [];
    const errors = runCleanupSteps([
      () => {
        throw new Error("missing pid file");
      },
      () => ran.push("stop daemon"),
      () => ran.push("restore server files"),
      () => ran.push("remove temp dir"),
    ]);
    expect(ran).toEqual([
      "stop daemon",
      "restore server files",
      "remove temp dir",
    ]);
    expect(errors).toHaveLength(1);
  });

  test("stops waiting at once when a stack process exits", async () => {
    let checks = 0;
    const started = Date.now();
    await expect(
      waitUntil(
        async () => {
          checks++;
          return null;
        },
        {
          timeoutMs: 10_000,
          intervalMs: 50,
          label: "readiness",
          failIf: () => (checks >= 2 ? "daemon exited (1)" : null),
        },
      ),
    ).rejects.toThrow("Stopped waiting for readiness: daemon exited (1)");
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

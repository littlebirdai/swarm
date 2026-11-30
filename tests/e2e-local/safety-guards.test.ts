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
  startLocalE2eStack,
} from "./local-stack.ts";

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

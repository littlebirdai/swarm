import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertSafeToStartLocalConvex,
  cleanConvexEnv,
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

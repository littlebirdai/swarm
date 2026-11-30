import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pollUntil } from "../test-helpers/pollUntil.js";
import {
  checkOwnedVersion,
  codexVersionCommand,
  describeOwnedGateState,
} from "./owned-agent-version.js";

const fakeClaude = resolve(
  import.meta.dir,
  "../test-helpers/fake-owned-claude.ts",
);
const fakeCodex = resolve(
  import.meta.dir,
  "../../../../packages/provider-adapter/test/fake-app-server.ts",
);
const claude = (...env: string[]) =>
  ["/usr/bin/env", ...env, process.execPath, fakeClaude, "--version"] as const;
const codex = (...env: string[]) =>
  [
    "/usr/bin/env",
    ...env,
    process.execPath,
    fakeCodex,
    "unused-dir",
    "--version",
  ] as const;

test("an installed Claude version at or above the minimum is supported", async () => {
  expect(await checkOwnedVersion(claude(), "2.1.319", 5_000)).toEqual({
    status: "supported",
    version: "2.1.319",
  });
  expect(
    await checkOwnedVersion(
      claude("FAKE_CLAUDE_VERSION=2.1.326"),
      "2.1.319",
      5_000,
    ),
  ).toEqual({
    status: "supported",
    version: "2.1.326",
  });
});

test("an installed Claude version below the minimum is unsupported", async () => {
  expect(
    await checkOwnedVersion(
      claude("FAKE_CLAUDE_VERSION=2.1.318"),
      "2.1.319",
      5_000,
    ),
  ).toEqual({
    status: "unsupported",
    reason: "version-too-old",
    version: "2.1.318",
    minVersion: "2.1.319",
  });
});

test("an installed Codex version at or above 0.153.4 is supported and older is unsupported", async () => {
  expect(await checkOwnedVersion(codex(), "0.153.4", 5_000)).toEqual({
    status: "supported",
    version: "0.153.4",
  });
  expect(
    await checkOwnedVersion(
      codex("FIXTURE_CODEX_VERSION=0.172.0"),
      "0.153.4",
      5_000,
    ),
  ).toEqual({
    status: "supported",
    version: "0.172.0",
  });
  expect(
    await checkOwnedVersion(
      codex("FIXTURE_CODEX_VERSION=0.153.3"),
      "0.153.4",
      5_000,
    ),
  ).toEqual({
    status: "unsupported",
    reason: "version-too-old",
    version: "0.153.3",
    minVersion: "0.153.4",
  });
});

test("codexVersionCommand replaces trailing app-server with --version", () => {
  expect(codexVersionCommand(["codex", "app-server"])).toEqual([
    "codex",
    "--version",
  ]);
  expect(codexVersionCommand(["/tmp/fake-codex"])).toEqual([
    "/tmp/fake-codex",
    "--version",
  ]);
});

test("a missing binary reports failed with missing reason", async () => {
  const directory = mkdtempSync(join(tmpdir(), "owned-version-"));
  try {
    expect(
      await checkOwnedVersion(
        [join(directory, "claude"), "--version"],
        "2.1.319",
        5_000,
      ),
    ).toEqual({ status: "failed", reason: "missing" });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a version check that does not answer in time reports a timeout", async () => {
  const started = performance.now();
  expect(
    await checkOwnedVersion(
      claude("FAKE_CLAUDE_VERSION_HANG=1"),
      "2.1.319",
      300,
    ),
  ).toEqual({ status: "failed", reason: "timeout" });
  expect(performance.now() - started).toBeLessThan(5_000);
});

test("a probe that never settles still times out", async () => {
  expect(
    await checkOwnedVersion(
      ["claude", "--version"],
      "2.1.319",
      50,
      () => new Promise<string>(() => {}),
    ),
  ).toEqual({ status: "failed", reason: "timeout" });
});

test("output without a version is unreadable", async () => {
  expect(
    await checkOwnedVersion(
      ["claude", "--version"],
      "2.1.319",
      1_000,
      async () => "Claude Code",
    ),
  ).toEqual({
    status: "failed",
    reason: "unreadable",
    detail: "no version in the output",
  });
});

test("a prerelease of the minimum version is unsupported", async () => {
  expect(
    await checkOwnedVersion(
      ["claude", "--version"],
      "2.1.319",
      1_000,
      async () => "2.1.319-beta.1 (Claude Code)",
    ),
  ).toEqual({
    status: "unsupported",
    reason: "version-too-old",
    version: "2.1.319-beta.1",
    minVersion: "2.1.319",
  });
});

test("describeOwnedGateState covers every gate state with a user-visible message", () => {
  expect(
    describeOwnedGateState("Codex", "0.153.4", { status: "unknown" }),
  ).toContain("not been checked");
  expect(
    describeOwnedGateState("Codex", "0.153.4", { status: "probing" }),
  ).toContain("Checking");
  expect(
    describeOwnedGateState("Codex", "0.153.4", {
      status: "supported",
      version: "0.172.0",
    }),
  ).toContain("0.172.0");
  expect(
    describeOwnedGateState("Codex", "0.153.4", {
      status: "unsupported",
      reason: "version-too-old",
      version: "0.153.3",
      minVersion: "0.153.4",
    }),
  ).toContain("below the minimum supported version 0.153.4");
  expect(
    describeOwnedGateState("Codex", "0.153.4", {
      status: "unsupported",
      reason: "missing-capability",
      version: "0.172.0",
      minVersion: "0.153.4",
      missingCapability: "experimentalApi",
    }),
  ).toContain("experimentalApi");
  expect(
    describeOwnedGateState("Codex", "0.153.4", {
      status: "failed",
      reason: "missing",
    }),
  ).toContain("not installed");
});

test("a timed-out version check kills the whole process group of a wrapper", async () => {
  const directory = mkdtempSync(join(tmpdir(), "owned-version-group-"));
  const pidFile = join(directory, "child");
  try {
    expect(
      await checkOwnedVersion(
        ["/bin/sh", "-c", `sleep 30 & echo $! > ${pidFile}; wait`],
        "2.1.319",
        300,
      ),
    ).toEqual({ status: "failed", reason: "timeout" });
    const child = Number(readFileSync(pidFile, "utf8"));
    const alive = () => {
      try {
        process.kill(child, 0);
        return true;
      } catch {
        return false;
      }
    };
    await pollUntil(() => !alive(), "the wrapper's child ends", { ms: 3_000 });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkOwnedVersion } from "./owned-agent-version.js";

const fake = resolve(import.meta.dir, "../test-helpers/fake-owned-claude.ts");
const claude = (...env: string[]) =>
  ["/usr/bin/env", ...env, process.execPath, fake, "--version"] as const;

test("an installed version that equals the pin matches", async () => {
  expect(await checkOwnedVersion(claude(), "2.1.319", 5_000)).toEqual({
    status: "match",
    version: "2.1.319",
  });
});

test("another installed version is a mismatch", async () => {
  expect(
    await checkOwnedVersion(
      claude("FAKE_CLAUDE_VERSION=2.1.400"),
      "2.1.319",
      5_000,
    ),
  ).toEqual({ status: "mismatch", version: "2.1.400" });
});

test("a missing binary reports missing", async () => {
  const directory = mkdtempSync(join(tmpdir(), "owned-version-"));
  try {
    expect(
      await checkOwnedVersion(
        [join(directory, "claude"), "--version"],
        "2.1.319",
        5_000,
      ),
    ).toEqual({ status: "missing" });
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
  ).toEqual({ status: "timeout" });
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
  ).toEqual({ status: "timeout" });
});

test("output without a version is unreadable", async () => {
  expect(
    await checkOwnedVersion(
      ["claude", "--version"],
      "2.1.319",
      1_000,
      async () => "Claude Code",
    ),
  ).toEqual({ status: "unreadable", reason: "no version in the output" });
});

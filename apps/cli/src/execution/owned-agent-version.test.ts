import { expect, test } from "bun:test";
import { patchEnv } from "@codecast/test-helpers/patchEnv";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pollUntil } from "../test-helpers/pollUntil.js";
import {
  checkOwnedVersion,
  codexVersionCommand,
  describeOwnedGateState,
  transitionGate,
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

test("an installed Claude version within 2.1.319 <= v < 3.0.0 is supported", async () => {
  expect(await checkOwnedVersion(claude(), "claude", 5_000)).toEqual({
    status: "supported",
    version: "2.1.319",
  });
  expect(
    await checkOwnedVersion(
      claude("FAKE_CLAUDE_VERSION=v2.1.326-beta.1+sha.abc"),
      "claude",
      5_000,
    ),
  ).toEqual({
    status: "supported",
    version: "2.1.326-beta.1+sha.abc",
  });
  expect(
    await checkOwnedVersion(
      claude("FAKE_CLAUDE_VERSION=3.0.0"),
      "claude",
      5_000,
    ),
  ).toEqual({
    status: "unsupported",
    reason: "version-too-new",
    version: "3.0.0",
    minVersion: "2.1.319",
    maxExclusiveVersion: "3.0.0",
  });
});

test("an installed Claude version below the minimum is unsupported", async () => {
  expect(
    await checkOwnedVersion(
      claude("FAKE_CLAUDE_VERSION=2.1.318"),
      "claude",
      5_000,
    ),
  ).toEqual({
    status: "unsupported",
    reason: "version-too-old",
    version: "2.1.318",
    minVersion: "2.1.319",
  });
});

test("an installed Codex version within 0.153.4 <= v < 1.0.0 is supported", async () => {
  expect(await checkOwnedVersion(codex(), "codex", 5_000)).toEqual({
    status: "supported",
    version: "0.153.4",
  });
  expect(
    await checkOwnedVersion(
      codex("FIXTURE_CODEX_VERSION=v0.172.0-rc.1+build.7"),
      "codex",
      5_000,
    ),
  ).toEqual({
    status: "supported",
    version: "0.172.0-rc.1+build.7",
  });
  expect(
    await checkOwnedVersion(
      codex("FIXTURE_CODEX_VERSION=0.153.3"),
      "codex",
      5_000,
    ),
  ).toEqual({
    status: "unsupported",
    reason: "version-too-old",
    version: "0.153.3",
    minVersion: "0.153.4",
  });
  expect(
    await checkOwnedVersion(
      codex("FIXTURE_CODEX_VERSION=1.0.0"),
      "codex",
      5_000,
    ),
  ).toEqual({
    status: "unsupported",
    reason: "version-too-new",
    version: "1.0.0",
    minVersion: "0.153.4",
    maxExclusiveVersion: "1.0.0",
  });
});

test("boot version probe passes agentSpawnPath in PATH", async () => {
  const restorePath = patchEnv({ PATH: "/usr/bin:/bin" });
  try {
    const result = await checkOwnedVersion(
      [
        "/bin/sh",
        "-c",
        'case ":$PATH:" in *":/opt/homebrew/bin:"*|*":/.local/bin:"*) echo "codex-cli 0.172.0" ;; *) echo "missing-path" ;; esac',
      ],
      "codex",
      5_000,
    );
    expect(result).toEqual({ status: "supported", version: "0.172.0" });
  } finally {
    restorePath();
  }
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

test("prereleases of the next major version are rejected as version-too-new", async () => {
  expect(
    await checkOwnedVersion(
      ["/bin/sh", "-c", 'echo "3.0.0-alpha.1 (Claude Code)"'],
      "claude",
      5_000,
    ),
  ).toEqual({
    status: "unsupported",
    reason: "version-too-new",
    version: "3.0.0-alpha.1",
    minVersion: "2.1.319",
    maxExclusiveVersion: "3.0.0",
  });
  expect(
    await checkOwnedVersion(
      ["/bin/sh", "-c", 'echo "codex-cli 1.0.0-rc.1"'],
      "codex",
      5_000,
    ),
  ).toEqual({
    status: "unsupported",
    reason: "version-too-new",
    version: "1.0.0-rc.1",
    minVersion: "0.153.4",
    maxExclusiveVersion: "1.0.0",
  });
});

test("a missing binary reports failed with missing reason", async () => {
  const directory = mkdtempSync(join(tmpdir(), "owned-version-"));
  try {
    expect(
      await checkOwnedVersion(
        [join(directory, "claude"), "--version"],
        "claude",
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
      "claude",
      300,
    ),
  ).toEqual({ status: "failed", reason: "timeout" });
  expect(performance.now() - started).toBeLessThan(5_000);
});

test("a probe that never settles still times out", async () => {
  expect(
    await checkOwnedVersion(
      ["claude", "--version"],
      "claude",
      50,
      () => new Promise<string>(() => {}),
    ),
  ).toEqual({ status: "failed", reason: "timeout" });
});

test("output without a version is unsupported", async () => {
  expect(
    await checkOwnedVersion(
      ["claude", "--version"],
      "claude",
      1_000,
      async () => "Claude Code",
    ),
  ).toEqual({
    status: "unsupported",
    reason: "unparseable",
    version: "",
    minVersion: "2.1.319",
  });
});

test("a prerelease of the minimum version is unsupported", async () => {
  expect(
    await checkOwnedVersion(
      ["claude", "--version"],
      "claude",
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

test("transitionGate enforces allowed edges and rejects invalid transitions", () => {
  expect(transitionGate({ status: "unknown" }, { status: "probing" })).toEqual({
    status: "probing",
  });
  expect(
    transitionGate(
      { status: "failed", reason: "timeout" },
      { status: "probing" },
    ),
  ).toEqual({ status: "probing" });
  expect(() =>
    transitionGate(
      {
        status: "unsupported",
        reason: "version-too-old",
        version: "0.153.3",
        minVersion: "0.153.4",
      },
      { status: "probing" },
    ),
  ).toThrow("Invalid owned gate transition");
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
      reason: "version-too-new",
      version: "1.0.0",
      minVersion: "0.153.4",
      maxExclusiveVersion: "1.0.0",
    }),
  ).toContain("unsupported major version 1.0.0");
  expect(
    describeOwnedGateState("Codex", "0.153.4", {
      status: "failed",
      reason: "missing",
    }),
  ).toContain("not installed");
});

test("an exact-pinned agent's gate messages name the verified version only", () => {
  const messages = [
    describeOwnedGateState(
      "Grok",
      "0.1.0",
      { status: "supported", version: "0.1.0" },
      true,
    ),
    describeOwnedGateState(
      "Grok",
      "0.1.0",
      {
        status: "unsupported",
        reason: "version-too-old",
        version: "0.0.9",
        minVersion: "0.1.0",
      },
      true,
    ),
    describeOwnedGateState(
      "Grok",
      "0.1.0",
      { status: "failed", reason: "missing" },
      true,
    ),
  ];
  expect(messages[0]).toContain("verified version 0.1.0");
  expect(messages[1]).toContain("owned sessions run only on 0.1.0");
  expect(messages[2]).toBe(
    "Grok is not installed; install Grok 0.1.0 to run owned sessions",
  );
  for (const message of messages) {
    expect(message).not.toContain("minimum");
    expect(message).not.toContain("or newer");
  }
});

test("a timed-out version check kills the whole process group of a wrapper", async () => {
  const directory = mkdtempSync(join(tmpdir(), "owned-version-group-"));
  const pidFile = join(directory, "child");
  try {
    expect(
      await checkOwnedVersion(
        ["/bin/sh", "-c", `sleep 30 & echo $! > ${pidFile}; wait`],
        "claude",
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

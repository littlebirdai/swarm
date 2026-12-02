import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalConfigDir,
  extractConfigDirFromCommand,
  isLocalOnlyDaemon,
  filterSameConfigDirDaemons,
  parsePsEnvConfigDir,
  shouldSkipStaleTmuxSweep,
} from "./processLineage.js";
import type { ProcRow } from "./processTable.js";

function daemonRow(pid: number, command: string): ProcRow {
  return { pid, ppid: 1, command };
}

describe("daemon config-dir isolation", () => {
  test("extracts --config-dir from daemon argv", () => {
    expect(
      extractConfigDirFromCommand("bun index.ts _daemon --config-dir /tmp/a"),
    ).toBe("/tmp/a");
    expect(
      extractConfigDirFromCommand("bun index.ts _daemon --config-dir=/tmp/b"),
    ).toBe("/tmp/b");
    expect(extractConfigDirFromCommand("bun index.ts _daemon")).toBeNull();
  });

  test("keeps spaces inside a --config-dir value", () => {
    expect(
      extractConfigDirFromCommand(
        "bun index.ts _daemon --config-dir /tmp/my dir --verbose",
      ),
    ).toBe("/tmp/my dir");
    expect(
      extractConfigDirFromCommand("bun index.ts _daemon --config-dir=/tmp/a b"),
    ).toBe("/tmp/a b");
  });

  test("keeps spaces inside CODECAST_DIR and HOME from ps eww output", () => {
    expect(
      parsePsEnvConfigDir(
        "bun index.ts _daemon HOME=/Users/al ice CODECAST_DIR=/tmp/iso dir PATH=/bin",
      ),
    ).toBe("/tmp/iso dir");
    expect(
      parsePsEnvConfigDir("bun index.ts _daemon HOME=/Users/al ice PATH=/bin"),
    ).toBe("/Users/al ice/.codecast");
  });

  test("compares config directories by their real path", () => {
    const root = mkdtempSync(join(tmpdir(), "daemon-isolation-"));
    try {
      const target = join(root, "real dir");
      const link = join(root, "link");
      mkdirSync(target);
      symlinkSync(target, link);
      expect(canonicalConfigDir(`${link}/`)).toBe(canonicalConfigDir(target));
      expect(canonicalConfigDir(join(root, "missing"))).toBe(
        join(canonicalConfigDir(root), "missing"),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("parses CODECAST_DIR and HOME from ps eww output", () => {
    expect(
      parsePsEnvConfigDir(
        "bun index.ts _daemon HOME=/Users/alice CODECAST_DIR=/tmp/iso",
      ),
    ).toBe("/tmp/iso");
    expect(
      parsePsEnvConfigDir("bun index.ts _daemon HOME=/Users/alice PATH=/bin"),
    ).toBe("/Users/alice/.codecast");
    expect(parsePsEnvConfigDir("bun index.ts _daemon PATH=/bin")).toBeNull();
  });

  test("filters orphan daemon candidates to those sharing our config dir", async () => {
    const sameFromArgv = daemonRow(
      101,
      "bun index.ts _daemon --config-dir /tmp/dir-a",
    );
    const otherFromArgv = daemonRow(
      102,
      "bun index.ts _daemon --config-dir /tmp/dir-b",
    );
    const sameFromEnv = daemonRow(103, "bun index.ts _daemon");
    const otherFromEnv = daemonRow(104, "bun index.ts _daemon");
    const unknownEnv = daemonRow(105, "bun index.ts _daemon");

    const envByPid = new Map<number, string | null>([
      [103, "/tmp/dir-a/"],
      [104, "/Users/host/.codecast"],
      [105, null],
    ]);

    const matched = await filterSameConfigDirDaemons(
      [sameFromArgv, otherFromArgv, sameFromEnv, otherFromEnv, unknownEnv],
      "/tmp/dir-a",
      (pid) => envByPid.get(pid) ?? null,
    );

    expect(matched.map((r) => r.pid)).toEqual([101, 103]);
  });
});

describe("local-only daemon isolation", () => {
  test("is on only when CODECAST_LOCAL_ONLY is 1", () => {
    expect(isLocalOnlyDaemon({ CODECAST_LOCAL_ONLY: "1" })).toBe(true);
    expect(isLocalOnlyDaemon({ CODECAST_LOCAL_ONLY: "0" })).toBe(false);
    expect(isLocalOnlyDaemon({})).toBe(false);
  });

  test("skips the stale tmux sweep for a local-only daemon", () => {
    expect(
      shouldSkipStaleTmuxSweep({ CODECAST_LOCAL_ONLY: "1" }, "/Users/alice"),
    ).toBe(true);
  });
});

describe("stale tmux sweep isolation", () => {
  test("runs when neither TMUX_TMPDIR nor non-default CODECAST_DIR is set", () => {
    expect(shouldSkipStaleTmuxSweep({}, "/Users/alice")).toBe(false);
    expect(
      shouldSkipStaleTmuxSweep(
        { CODECAST_DIR: "/Users/alice/.codecast" },
        "/Users/alice",
      ),
    ).toBe(false);
  });

  test("skips when TMUX_TMPDIR is set", () => {
    expect(
      shouldSkipStaleTmuxSweep(
        { TMUX_TMPDIR: "/tmp/e2e-tmux" },
        "/Users/alice",
      ),
    ).toBe(true);
  });

  test("skips when CODECAST_DIR points away from the default directory", () => {
    expect(
      shouldSkipStaleTmuxSweep(
        { CODECAST_DIR: "/tmp/e2e-codecast" },
        "/Users/alice",
      ),
    ).toBe(true);
  });
});

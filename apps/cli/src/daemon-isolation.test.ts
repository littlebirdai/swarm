import { describe, expect, test } from "bun:test";
import {
  extractConfigDirFromCommand,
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

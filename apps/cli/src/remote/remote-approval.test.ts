import { expect, test } from "bun:test";
import { Command } from "commander";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { registerRemoteCommand } from "./cli";
import { remotePrompt } from "./session-move";

test("swarm remote run rejects a caller-selected permission mode", async () => {
  const program = new Command();
  program.exitOverride().configureOutput({ writeErr: () => {} });
  registerRemoteCommand(program);
  await expect(
    program.parseAsync(
      ["remote", "run", "session", "prompt", "--mode", "bypassPermissions"],
      { from: "user" },
    ),
  ).rejects.toThrow("unknown option '--mode'");
});

test("the remote prompt uses managed swarm exec with literal arguments", () => {
  const folder = mkdtempSync(join(tmpdir(), "remote-approval-"));
  const path = process.env.PATH;
  try {
    writeFileSync(
      join(folder, "ssh"),
      '#!/bin/sh\nfor arg do last=$arg; done\nprintf "%s" "$last"\n',
      { mode: 0o755 },
    );
    process.env.PATH = [folder, path].join(delimiter);
    const launch = remotePrompt(
      {
        address: "fixture.invalid",
        user: "fixture",
        keyPath: join(folder, "unread-key"),
        remoteBaseDir: "/work",
      },
      "/work/example",
      "session with space",
      "--literal prompt",
    );
    expect(launch).toContain(
      "swarm exec --agent claude --resume 'session with space' --output-format json -- '--literal prompt' </dev/null",
    );
  } finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
    rmSync(folder, { recursive: true, force: true });
  }
});

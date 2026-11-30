import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const codex = Bun.which("codex");
test.skipIf(!codex)(
  "E1 native Codex X4 rejects untrusted in config.toml",
  () => {
    const root = mkdtempSync(join(tmpdir(), "codex-config-approval-"));
    try {
      writeFileSync(
        join(root, "config.toml"),
        'approval_policy = "untrusted"\n',
      );
      const result = Bun.spawnSync(
        [codex!, "app-server", "--print-startup-config"],
        {
          cwd: root,
          env: { PATH: process.env.PATH, HOME: root, CODEX_HOME: root },
          timeout: 10_000,
        },
      );
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout.toString() + result.stderr.toString()).toContain(
        'approval_policy = \\"untrusted\\" is no longer supported',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(!codex)("E1 native Codex X12 layers profile instructions", () => {
  const root = mkdtempSync(join(tmpdir(), "codex-profile-approval-"));
  try {
    const marker = "NATIVE_PROFILE_MARKER";
    const instructions = join(root, "instructions.txt");
    writeFileSync(instructions, marker);
    writeFileSync(
      join(root, "fixture.config.toml"),
      `model_instructions_file = ${JSON.stringify(instructions)}\n`,
    );
    const run = (profile: string[]) =>
      Bun.spawnSync(
        [
          codex!,
          ...profile,
          "-C",
          root,
          "debug",
          "prompt-input",
          "Run the local fixture",
        ],
        {
          cwd: root,
          env: { PATH: process.env.PATH, HOME: root, CODEX_HOME: root },
          timeout: 10_000,
        },
      );
    const plain = run([]);
    const configured = run(["--profile", "fixture"]);
    expect(plain.exitCode).toBe(0);
    expect(configured.exitCode).toBe(0);
    expect(plain.stdout.toString()).not.toContain(marker);
    expect(configured.stdout.toString()).toContain(marker);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

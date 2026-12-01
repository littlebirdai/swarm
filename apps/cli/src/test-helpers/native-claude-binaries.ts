import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

function bundledClaude() {
  try {
    const sdk = Bun.resolveSync(
      "@anthropic-ai/claude-agent-sdk",
      import.meta.dir,
    );
    const packageName = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
    const manifest = Bun.resolveSync(
      `${packageName}/package.json`,
      dirname(sdk),
    );
    const executable = join(
      dirname(manifest),
      process.platform === "win32" ? "claude.exe" : "claude",
    );
    return existsSync(executable) ? executable : undefined;
  } catch {
    return undefined;
  }
}

export const claudeBinaries = {
  path: Bun.which("claude") ?? undefined,
  bundled: bundledClaude(),
};

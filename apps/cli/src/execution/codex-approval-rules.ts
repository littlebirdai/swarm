import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";

function directories(cwd: string, codexHome: string | undefined): string[] {
  const paths = new Set([
    join(codexHome || join(homedir(), ".codex"), "rules"),
    "/etc/codex/rules",
  ]);
  let path = resolve(cwd);
  for (;;) {
    paths.add(join(path, ".codex", "rules"));
    const parent = dirname(path);
    if (parent === path) return [...paths];
    path = parent;
  }
}

function nonAllowRules(source: string) {
  const tokens =
    source.match(
      /#[^\n]*|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z_][A-Za-z_0-9]*|[^\s]/g,
    ) ?? [];
  const code = tokens.filter((token) => !token.startsWith("#"));
  let cursor = 0;
  while (cursor < code.length) {
    if (code[cursor++] !== "prefix_rule" || code[cursor++] !== "(")
      return false;
    let decision: string | undefined;
    let depth = 1;
    for (; cursor < code.length && depth > 0; cursor++) {
      const token = code[cursor];
      if (depth === 1 && token === "decision" && code[cursor + 1] === "=") {
        if (
          decision !== undefined ||
          ![",", ")"].includes(code[cursor + 3] ?? "")
        )
          return false;
        decision = code[cursor + 2];
      }
      if (token === "(") return false;
      if (token === "[" || token === "{") depth++;
      if (token === ")" || token === "]" || token === "}") depth--;
    }
    if (
      depth !== 0 ||
      !['"deny"', "'deny'", '"prompt"', "'prompt'"].includes(decision ?? "")
    )
      return false;
  }
  return true;
}

export function checkCodexApprovalRules(
  cwd: string,
  codexHome: string | undefined,
) {
  for (const directory of directories(cwd, codexHome)) {
    let files: string[];
    try {
      files = readdirSync(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new Error(
        `Swarm could not check Codex approval rules in ${directory}.`,
      );
    }
    for (const name of files) {
      if (!name.endsWith(".rules")) continue;
      const file = join(directory, name);
      if (!nonAllowRules(readFileSync(file, "utf8"))) {
        throw new Error(
          `Codex could use a rule in ${file} to approve a request without asking. Swarm refuses this launch.`,
        );
      }
    }
  }
}

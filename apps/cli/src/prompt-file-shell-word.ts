import * as fs from "node:fs";
import * as path from "node:path";

const PROMPT_PATH_RE = /^[A-Za-z0-9_./-]+$/;

export function promptFileShellWord(
  dir: string,
  key: string,
  text: string,
  opts: { once?: boolean } = {},
): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${key.replace(/[^A-Za-z0-9_-]/g, "_")}.md`);
  if (!PROMPT_PATH_RE.test(file))
    throw new Error(`prompt path is not shell-safe: ${file}`);
  fs.writeFileSync(file, text, { mode: 0o600 });
  return opts.once ? `"$(cat ${file}; rm -f ${file})"` : `"$(cat ${file})"`;
}

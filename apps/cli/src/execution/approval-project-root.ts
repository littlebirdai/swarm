import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export function projectRootOf(dir: string | undefined): string | undefined {
  if (!dir) return undefined;
  const home = os.homedir();
  let start = path.resolve(dir);
  try {
    start = fs.realpathSync(start);
  } catch {}
  for (let d = start; ; d = path.dirname(d)) {
    if (d === home || d === "/") return undefined;
    if (fs.existsSync(path.join(d, ".git"))) return d;
    if (path.dirname(d) === d) return undefined;
  }
}

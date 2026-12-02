import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promptFileShellWord } from "./prompt-file-shell-word.js";

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "prompt-file-")),
  );
  scratch.push(d);
  return d;
};
const argvThroughShell = (word: string): string[] =>
  execFileSync("sh", ["-c", `printf '%s\\0' --flag -- ${word}`], {
    encoding: "utf8",
  })
    .split("\0")
    .slice(0, -1);

test("a once word carries any text as one argument and removes its file", () => {
  const dir = tmp();
  const text = `- "quoted" $(rm -rf nothing) \`tick\` $HOME 'single'\n\nsecond; echo hi | cat`;
  const word = promptFileShellWord(dir, "jx7conv", text, { once: true });
  expect(word).toBe(`"$(cat ${dir}/jx7conv.md; rm -f ${dir}/jx7conv.md)"`);
  expect(fs.statSync(path.join(dir, "jx7conv.md")).mode & 0o777).toBe(0o600);
  expect(argvThroughShell(word)).toEqual(["--flag", "--", text]);
  expect(fs.existsSync(path.join(dir, "jx7conv.md"))).toBe(false);
}, 30_000);

test("a kept prompt file stays for the next launch", () => {
  const dir = tmp();
  expect(promptFileShellWord(dir, "a b/c", "hi")).toBe(
    `"$(cat ${dir}/a_b_c.md)"`,
  );
  expect(fs.readFileSync(path.join(dir, "a_b_c.md"), "utf8")).toBe("hi");
});

test("refuses a directory the shell would have to parse", () => {
  expect(() =>
    promptFileShellWord(path.join(tmp(), "has space"), "k", "hi"),
  ).toThrow("not shell-safe");
});

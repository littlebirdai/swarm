import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  changedPlanModeTranscripts,
  readBackfillWatermark,
  readTranscriptPlan,
  writeBackfillWatermark,
} from "./plan-mode-backfill.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-mode-backfill-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const line = (entry: object) => JSON.stringify(entry);
const planLine = (plan: string) =>
  line({
    type: "assistant",
    message: {
      content: [{ type: "tool_use", name: "ExitPlanMode", input: { plan } }],
    },
  });

function transcript(name: string, lines: string[]): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, lines.join("\n") + "\n");
  return file;
}

test("finds a plan several chunks into a transcript, across a chunk boundary and multibyte text", async () => {
  const filler = Array.from({ length: 3_000 }, (_, i) =>
    line({ type: "user", text: `é${"x".repeat(200)}${i}` }),
  );
  const file = transcript("big.jsonl", [
    line({ type: "user", cwd: "/work/repo" }),
    ...filler,
    line({ type: "assistant", text: "mentions ExitPlanMode in prose" }),
    planLine("## Plan ✓\n1. step"),
  ]);
  expect(fs.statSync(file).size).toBeGreaterThan(512 * 1024);
  expect(await readTranscriptPlan(file)).toEqual({
    plan: "## Plan ✓\n1. step",
    cwd: "/work/repo",
  });
});

test("reads a final line with no trailing newline", async () => {
  const file = path.join(dir, "tail.jsonl");
  fs.writeFileSync(file, planLine("last"));
  expect(await readTranscriptPlan(file)).toEqual({ plan: "last" });
});

test("a transcript without a plan answers null", async () => {
  const file = transcript("none.jsonl", [
    line({ type: "user", cwd: "/w" }),
    line({ type: "assistant", text: "hello" }),
  ]);
  expect(await readTranscriptPlan(file)).toBeNull();
});

test("only transcripts changed since the watermark are offered", async () => {
  const projects = path.join(dir, "projects");
  const project = path.join(projects, "-work-repo");
  fs.mkdirSync(project, { recursive: true });
  const old = path.join(project, "old-session.jsonl");
  const fresh = path.join(project, "new-session.jsonl");
  fs.writeFileSync(old, planLine("old"));
  fs.writeFileSync(fresh, planLine("new"));
  fs.writeFileSync(path.join(project, "sessions-index.jsonl"), "");
  fs.writeFileSync(path.join(project, "notes.txt"), "");
  const watermark = Date.now() - 60_000;
  fs.utimesSync(
    old,
    new Date(watermark - 60_000),
    new Date(watermark - 60_000),
  );

  const offered = async (since: number) => {
    const out: string[] = [];
    for await (const t of changedPlanModeTranscripts(projects, since))
      out.push(`${t.projectDir}/${t.sessionId}`);
    return out.sort();
  };
  expect(await offered(0)).toEqual([
    "-work-repo/new-session",
    "-work-repo/old-session",
  ]);
  expect(await offered(watermark)).toEqual(["-work-repo/new-session"]);
  expect(await offered(Date.now() + 60_000)).toEqual([]);
  const missing: unknown[] = [];
  for await (const t of changedPlanModeTranscripts(path.join(dir, "no"), 0))
    missing.push(t);
  expect(missing).toEqual([]);
});

test("the watermark round-trips and reads as zero when absent or corrupt", async () => {
  const file = path.join(dir, "plan-mode-backfill.json");
  expect(await readBackfillWatermark(file)).toBe(0);
  await writeBackfillWatermark(file, 1234);
  expect(await readBackfillWatermark(file)).toBe(1234);
  fs.writeFileSync(file, "{");
  expect(await readBackfillWatermark(file)).toBe(0);
});

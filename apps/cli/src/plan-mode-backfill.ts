import * as fs from "fs";
import * as path from "path";
import { StringDecoder } from "string_decoder";
import { writeFileAtomicAsync } from "./fsAtomic.js";

const CHUNK_BYTES = 256 * 1024;
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const PLAN_MARKER = "ExitPlanMode";

export type TranscriptPlan = { plan: string; cwd?: string };

function planInLine(line: string): string | undefined {
  try {
    const entry = JSON.parse(line);
    const msg = entry.message || entry;
    const blocks: unknown[] = Array.isArray(msg.content) ? msg.content : [];
    for (const block of blocks as {
      type?: string;
      name?: string;
      input?: { plan?: unknown };
    }[]) {
      if (
        block.type === "tool_use" &&
        block.name === PLAN_MARKER &&
        typeof block.input?.plan === "string" &&
        block.input.plan
      )
        return block.input.plan;
    }
  } catch {}
  return undefined;
}

function cwdInLine(line: string): string | undefined {
  if (!line.includes('"cwd"')) return undefined;
  try {
    const cwd = JSON.parse(line).cwd;
    return typeof cwd === "string" && cwd ? cwd : undefined;
  } catch {
    return undefined;
  }
}

export async function readTranscriptPlan(
  filePath: string,
): Promise<TranscriptPlan | null> {
  const fh = await fs.promises.open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    const decoder = new StringDecoder("utf8");
    let carry = "";
    let overflow = false;
    let cwd: string | undefined;
    let position = 0;
    const take = (line: string): string | undefined => {
      cwd ??= cwdInLine(line);
      return line.includes(PLAN_MARKER) ? planInLine(line) : undefined;
    };
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, CHUNK_BYTES, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      const lines = (carry + decoder.write(buf.subarray(0, bytesRead))).split(
        "\n",
      );
      carry = lines.pop() ?? "";
      for (const line of lines) {
        if (overflow) {
          overflow = false;
          continue;
        }
        const plan = take(line);
        if (plan) return { plan, cwd };
      }
      if (carry.length > MAX_LINE_BYTES) {
        carry = "";
        overflow = true;
      }
    }
    carry += decoder.end();
    const plan = overflow ? undefined : take(carry);
    return plan ? { plan, cwd } : null;
  } finally {
    await fh.close();
  }
}

export type PlanModeTranscript = {
  sessionId: string;
  filePath: string;
  projectDir: string;
};

export async function* changedPlanModeTranscripts(
  projectsDir: string,
  since: number,
): AsyncGenerator<PlanModeTranscript> {
  let dirs: fs.Dirent[];
  try {
    dirs = await fs.promises.readdir(projectsDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const dirPath = path.join(projectsDir, dir.name);
    let files: string[];
    try {
      files = await fs.promises.readdir(dirPath);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith(".jsonl") || file.includes("sessions-index")) continue;
      const filePath = path.join(dirPath, file);
      if (since > 0) {
        try {
          if ((await fs.promises.stat(filePath)).mtimeMs < since) continue;
        } catch {
          continue;
        }
      }
      yield {
        sessionId: file.slice(0, -".jsonl".length),
        filePath,
        projectDir: dir.name,
      };
    }
  }
}

export async function readBackfillWatermark(file: string): Promise<number> {
  try {
    const at = JSON.parse(await fs.promises.readFile(file, "utf-8")).scanned_at;
    return typeof at === "number" ? at : 0;
  } catch {
    return 0;
  }
}

export async function writeBackfillWatermark(
  file: string,
  at: number,
): Promise<void> {
  await writeFileAtomicAsync(file, JSON.stringify({ scanned_at: at }));
}

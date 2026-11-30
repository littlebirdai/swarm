import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export const MAX_CLAUDE_CHECKPOINTS = 1024;

const sessionIdPattern =
  /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu;

export type ClaudeCheckpoint = {
  readonly epoch: number;
  readonly sessionId: string;
  readonly cwd: string;
};

function fileOf(directory: string, conversationId: string): string {
  const name = createHash("sha256").update(conversationId).digest("hex");
  return join(directory, `${name.slice(0, 32)}.json`);
}

export function readClaudeCheckpoint(
  directory: string,
  conversationId: string,
  epoch: number,
): ClaudeCheckpoint | undefined {
  let stored: Partial<ClaudeCheckpoint>;
  try {
    stored = JSON.parse(
      readFileSync(fileOf(directory, conversationId), "utf8"),
    );
  } catch {
    return undefined;
  }
  if (
    stored.epoch !== epoch ||
    typeof stored.sessionId !== "string" ||
    !sessionIdPattern.test(stored.sessionId) ||
    typeof stored.cwd !== "string"
  )
    return undefined;
  return { epoch, sessionId: stored.sessionId, cwd: stored.cwd };
}

function prune(directory: string, keep: ReadonlySet<string>): void {
  const files = readdirSync(directory).filter((name) => name.endsWith(".json"));
  if (files.length <= MAX_CLAUDE_CHECKPOINTS) return;
  const aged = files
    .map((name) => join(directory, name))
    .filter((path) => !keep.has(path))
    .map((path) => ({ path, at: statSync(path).mtimeMs }))
    .sort((a, b) => a.at - b.at);
  for (const { path } of aged.slice(0, files.length - MAX_CLAUDE_CHECKPOINTS))
    unlinkSync(path);
}

export function writeClaudeCheckpoint(
  directory: string,
  conversationId: string,
  checkpoint: ClaudeCheckpoint,
  retained: Iterable<string> = [],
): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = fileOf(directory, conversationId);
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(checkpoint), { mode: 0o600 });
  renameSync(temporary, file);
  prune(
    directory,
    new Set([file, ...[...retained].map((id) => fileOf(directory, id))]),
  );
}

export function rotatedCheckpoint(data: unknown): string | undefined {
  const checkpoint =
    data && typeof data === "object"
      ? (data as { checkpoint?: unknown }).checkpoint
      : undefined;
  return typeof checkpoint === "string" && sessionIdPattern.test(checkpoint)
    ? checkpoint
    : undefined;
}

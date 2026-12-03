import * as fs from "fs";
import { timeSyncFs } from "./slowSync.js";
import { sessionMetaHeadCut } from "./transcriptWindow.js";

export function readFileHead(
  filePath: string,
  maxBytes: number = 8192,
): string {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.slice(0, bytesRead).toString("utf-8");
  } finally {
    fs.closeSync(fd);
  }
}

// The transcript head reader for anything that PARSES the first lines (cwd,
// session id, session_meta). A fixed byte prefix is the wrong tool for that:
// Codex 0.153 writes its session_meta line with the full base_instructions text
// inline (22KB observed on 2026-09-05), so a 5000-byte prefix cut inside that
// line, JSON.parse threw, and every field on it read as absent. The resume then
// refused for "no cwd", regenerated the rollout from Convex under the daemon's
// own cwd (/), and re-resumed into Codex's "Choose working directory" picker
// on every delivery. Reads whole lines: 64KB at a time until `minLines` are
// complete (or EOF / `maxBytes`), so the caller sees the same superset a
// 64KB prefix gave it whenever that was enough, and the full lines when not.
// A read that stops before EOF ends at its last newline: the cut line after it
// would only fail to parse.
const HEAD_LINES_CHUNK = 65536;

export function readFileHeadLines(
  filePath: string,
  minLines = 8,
  maxBytes = 4 * 1024 * 1024,
): string {
  const fd = fs.openSync(filePath, "r");
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    let newlines = 0;
    while (total < maxBytes && newlines < minLines) {
      const want = Math.min(HEAD_LINES_CHUNK, maxBytes - total);
      const buf = Buffer.alloc(want);
      const n = fs.readSync(fd, buf, 0, want, total);
      if (n <= 0) break;
      const got = buf.subarray(0, n);
      for (const b of got) if (b === 0x0a) newlines++;
      chunks.push(got);
      total += n;
    }
    const head = Buffer.concat(chunks, total);
    const atEof = total < maxBytes && newlines < minLines;
    const lastNewline = atEof ? -1 : head.lastIndexOf(0x0a);
    return (
      lastNewline >= 0 ? head.subarray(0, lastNewline + 1) : head
    ).toString("utf-8");
  } finally {
    fs.closeSync(fd);
  }
}

// Codex stacks a rollout's full fork lineage as the leading run of session_meta records
// (each ~37KB, because base_instructions embeds the whole system prompt), so a fixed-size
// head read can't reach the chain root. Read complete lines from offset 0 until the first
// non-session_meta line, returning just that leading block for extractCodexForkRoot. This
// is position-independent (works on incremental syncs) and bounded by a deep-chain cap.
export function readCodexSessionMetaHead(filePath: string): string {
  return timeSyncFs("readCodexSessionMetaHead", filePath, () =>
    readCodexSessionMetaHeadSync(filePath),
  );
}

const CODEX_META_HEAD_CHUNK = 256 * 1024;

const CODEX_META_HEAD_MAX = 16 * 1024 * 1024;

/** Where the leading session_meta block ends: the index just past its last
 *  line, or -1 while no complete non meta line exists yet. */

function readCodexSessionMetaHeadSync(filePath: string): string {
  const fd = fs.openSync(filePath, "r");
  try {
    let acc = "";
    let offset = 0;
    while (offset < CODEX_META_HEAD_MAX) {
      const buf = Buffer.alloc(CODEX_META_HEAD_CHUNK);
      const bytesRead = fs.readSync(fd, buf, 0, CODEX_META_HEAD_CHUNK, offset);
      if (bytesRead === 0) break;
      acc += buf.subarray(0, bytesRead).toString("utf-8");
      offset += bytesRead;
      const cut = sessionMetaHeadCut(acc);
      if (cut >= 0) return acc.slice(0, cut);
      if (bytesRead < CODEX_META_HEAD_CHUNK) break; // EOF: whole file is session_meta (or empty)
    }
    return acc;
  } finally {
    fs.closeSync(fd);
  }
}

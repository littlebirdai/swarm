import * as path from "path";
import type { RemoteLog, LogLevel } from "./daemon-commands/dependencies.js";
import * as fs from "fs";
import { transcriptFailureLog } from "./workers/ingestRetryOwner.js";
import { defaultConfigDir } from "./config/configDir.js";

const CONFIG_DIR = defaultConfigDir();

// Under `bun test` (which sets NODE_ENV=test) every log() from imported daemon
// code must NOT append to the real daemon.log: test noise interleaved with the
// live daemon's lines poisons the exact forensics the log exists for (fake
// "Injected via tmux" / "[TEST]" lines misled the 2026-08-15 stall hunt).
export const LOG_FILE =
  process.env.NODE_ENV === "test"
    ? path.join(process.env.TMPDIR || "/tmp", "codecast-test-daemon.log")
    : path.join(CONFIG_DIR, "daemon.log");

const MAX_LOG_QUEUE_SIZE = 500;

const LOG_QUEUE_FILE = path.join(CONFIG_DIR, "log-queue.json");

export let remoteLogQueue: RemoteLog[] = [];

export function loadPersistedLogQueue(): void {
  try {
    if (fs.existsSync(LOG_QUEUE_FILE)) {
      const data = JSON.parse(fs.readFileSync(LOG_QUEUE_FILE, "utf-8"));
      if (Array.isArray(data) && data.length > 0) {
        remoteLogQueue = [...data, ...remoteLogQueue].slice(
          -MAX_LOG_QUEUE_SIZE,
        );
        fs.unlinkSync(LOG_QUEUE_FILE);
      }
    }
  } catch {}
}

export function persistLogQueue(): void {
  if (remoteLogQueue.length === 0) return;
  try {
    fs.writeFileSync(LOG_QUEUE_FILE, JSON.stringify(remoteLogQueue), {
      mode: 0o600,
    });
  } catch {}
}

// Only actionable levels are worth uploading. debug/info (dominated by the
// [HEARTBEAT] firehose) bloated the server's daemon_logs table, so they stay
// local-only. The server also drops them on insert; this just avoids the upload.
function shouldUploadLog(level: LogLevel): boolean {
  return level === "warn" || level === "error";
}

export function enqueueRemoteLog(entry: RemoteLog): void {
  if (!shouldUploadLog(entry.level)) return;
  remoteLogQueue.push(entry);
  if (remoteLogQueue.length > MAX_LOG_QUEUE_SIZE) {
    remoteLogQueue.shift();
  }
}

// The most recent log line, kept so a freeze report can name what the loop was
// doing when it stopped — the last thing that logged is the best available
// witness for what blocked it (see startLoopFreezeProbe).
export let lastLogLine = "";

// Debug-level lines (per-session resource dumps, per-pane "no prompt found"
// probes) are the bulk of daemon.log by bytes — ~70% on 2026-08-15 — and only
// useful when chasing one specific session. They are dropped unless enabled.
const DEBUG_LOG_ENABLED = process.env.CODECAST_DAEMON_DEBUG === "1";

// info/debug lines are buffered and flushed on a short timer; warn/error still
// write synchronously. At ~4k lines/hour, one appendFileSync per line was a
// steady stream of blocking disk writes on the main thread. The buffer is also
// flushed synchronously on process "exit" (which process.exit() fires) so the
// last lines before a crash or self-restart are never lost.
const LOG_FILE_FLUSH_INTERVAL_MS = 250;
let logBuffer: string[] = [];
let logFlushTimer: NodeJS.Timeout | null = null;
export function flushLogBuffer(): void {
  if (logBuffer.length === 0) return;
  const chunk = logBuffer.join("");
  logBuffer = [];
  try {
    fs.appendFileSync(LOG_FILE, chunk);
  } catch {}
}
function scheduleLogFlush(): void {
  if (logFlushTimer) return;
  logFlushTimer = setTimeout(() => {
    logFlushTimer = null;
    flushLogBuffer();
  }, LOG_FILE_FLUSH_INTERVAL_MS);
  logFlushTimer.unref?.();
}

export function log(
  message: string,
  level: LogLevel = "info",
  metadata?: RemoteLog["metadata"],
): void {
  if (level === "debug" && !DEBUG_LOG_ENABLED) return;
  const timestamp = new Date().toISOString();
  const levelTag = level === "info" ? "" : `[${level.toUpperCase()}] `;
  const line = `[${timestamp}] ${levelTag}${message}\n`;
  if (level === "warn" || level === "error") {
    // Keep ordering: anything buffered goes out first, then this line.
    flushLogBuffer();
    fs.appendFileSync(LOG_FILE, line);
  } else {
    logBuffer.push(line);
    scheduleLogFlush();
  }
  lastLogLine = `${timestamp} ${message.slice(0, 160)}`;

  enqueueRemoteLog({
    level,
    message: message.slice(0, 2000),
    metadata,
    timestamp: Date.now(),
  });
}

export const logTranscriptFailure = transcriptFailureLog((line) => log(line));
export function logError(
  message: string,
  error?: Error,
  sessionId?: string,
): void {
  const errMsg = error ? `${message}: ${error.message}` : message;
  log(errMsg, "error", {
    session_id: sessionId,
    error_code: error?.name,
    stack: error?.stack?.slice(0, 1000),
  });
}

export function logWarn(message: string, sessionId?: string): void {
  log(message, "warn", { session_id: sessionId });
}

export function logDelivery(
  message: string,
  metadata?: RemoteLog["metadata"],
): void {
  log(message, "info", metadata);
  enqueueRemoteLog({
    level: "info",
    message: `[DELIVERY] ${message.slice(0, 2000)}`,
    metadata,
    timestamp: Date.now(),
  });
}

// Standard catch handler for fire-and-forget Convex calls. Previously these used
// `.catch(() => {})` and silently swallowed errors, which hid Convex outages,
// auth-token expiry, and stuck mutations. Logs at info level to keep noise reasonable
// while still leaving a breadcrumb when the sync layer fails.
export function logConvexFailure(err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  log(`[convex-bg] mutation failed: ${msg}`);
}

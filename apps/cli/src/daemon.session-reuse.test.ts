import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  startedSessionGuard,
  STARTED_SESSION_BOOT_WINDOW_MS,
} from "./daemon.js";

// Source-invariant guards: the fix relies on two structural properties that are
// easy to silently regress. These assert against daemon.ts text (they do not
// execute the daemon).
const daemonSource = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "daemon.ts"),
  "utf8",
);

describe("double-start fix invariants", () => {
  test("normal resumes retain the conversation stamp across daemon restarts", () => {
    const innerSource = fs.readFileSync(
      path.join(
        path.dirname(fileURLToPath(import.meta.url)),
        "auto-resume-inner.ts",
      ),
      "utf8",
    );
    const start = innerSource.indexOf("async function autoResumeSessionInner");
    const end = innerSource.indexOf("`Auto-resumed", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(innerSource.slice(start, end)).toMatch(
      /setTmuxSessionOption\(\s*tmuxSession,\s*"@codecast_conversation_id",\s*conversationId,?\s*\)/,
    );
  });
});

// A transfer ("run on this device") queues resume_session for the destination.
// On 2026-09-19 two transfers did nothing: each conversation still had a start
// record from 18 hours earlier (the pane was started here while another device
// owned the conversation, so its first message was never delivered and the pane
// never linked). The resume guard treated any unlinked record as "freshly
// started" and returned early, so no pane was started and no delivery was
// scheduled until the human pressed kill and restart.
describe("startedSessionGuard", () => {
  const now = 1_789_826_355_000;

  test("skips the resume while an unlinked pane is still inside its boot window", () => {
    expect(startedSessionGuard({ startedAt: now - 5_000 }, false, now)).toBe(
      "skip_booting",
    );
    expect(
      startedSessionGuard(
        { startedAt: now - STARTED_SESSION_BOOT_WINDOW_MS + 1 },
        false,
        now,
      ),
    ).toBe("skip_booting");
  });

  test("replaces an unlinked start record that outlived its boot window", () => {
    expect(
      startedSessionGuard(
        { startedAt: now - STARTED_SESSION_BOOT_WINDOW_MS },
        false,
        now,
      ),
    ).toBe("replace_stale");
    expect(
      startedSessionGuard({ startedAt: now - 18 * 60 * 60 * 1000 }, false, now),
    ).toBe("replace_stale");
  });

  test("proceeds when there is no record or the conversation is linked", () => {
    expect(startedSessionGuard(undefined, false, now)).toBe("proceed");
    expect(startedSessionGuard({ startedAt: now - 5_000 }, true, now)).toBe(
      "proceed",
    );
  });
});

// 2026-09-19: pulling a four minute old session to this machine logged "not
// found locally", rebuilt its transcript from the server over the real file,
// then failed with "Reconstituted file not found" while the file sat at that
// exact path. findSessionFile answers null on the first ask for a transcript
// younger than the index; the resume path treats null as absent.
describe("autoResumeSession transcript lookup", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const inner = fs.readFileSync(
    path.join(here, "auto-resume-inner.ts"),
    "utf-8",
  );
  const launch = fs.readFileSync(path.join(here, "resume-launch.ts"), "utf-8");
  const start = inner.indexOf(
    "const forkFromSessionId = opts?.forkFromSessionId;",
  );
  const rebuildAt = inner.indexOf("await reconstituteResumeTranscript(", start);
  const reconStart = launch.indexOf(
    "async function reconstituteResumeTranscript(",
  );
  const reconEnd = launch.indexOf(
    "Reconstituted file not found at expected path",
    reconStart,
  );

  test("awaits ground truth before it decides the transcript is missing", () => {
    expect(start).toBeGreaterThan(-1);
    expect(rebuildAt).toBeGreaterThan(start);
    expect(reconEnd).toBeGreaterThan(reconStart);
    const body =
      inner.slice(start, rebuildAt) + launch.slice(reconStart, reconEnd);
    expect(body).toContain(
      "await awaitRecentSessionFile(\n    forkFromSessionId ?? sessionId,\n  )",
    );
    expect(body).toContain("await awaitRecentSessionFile(reconId)");
    expect(body).not.toMatch(/sessionFile = findSessionFile\(/);
  });
});

// An adopted pane keeps its real age. Both adoption sites stamped Date.now(),
// so each daemon restart made an old unlinked pane "freshly started" again and
// the resume guard skipped the very resume that would have replaced it.
describe("adopted panes keep their tmux creation time", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const source = fs.readFileSync(path.join(here, "daemon.ts"), "utf-8");

  test("warm restart reads session_created", () => {
    const warmStart = source.indexOf(
      "const cachedSessionId = findCachedSessionIdForConversation(",
    );
    expect(warmStart).toBeGreaterThan(-1);
    const warm = source.slice(
      warmStart,
      source.indexOf(
        "ensureManagedSessionHeartbeat(recoveredTmuxSession)",
        warmStart,
      ),
    );
    expect(warm).toContain(
      "startedAt:\n                      await tmuxSessionCreatedAtMs(recoveredTmuxSession)",
    );
  });
});

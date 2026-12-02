import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RetryQueue } from "../src/retry-queue";

const RAW_SECRET = "trace-raw-secret-4Kd9Qw2Zp7Lm1Xv6";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function legacyQueueFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "retry-legacy-trace-"));
  dirs.push(dir);
  const file = join(dir, "retry-queue.json");
  const now = Date.now();
  writeFileSync(
    file,
    JSON.stringify([
      {
        id: "addMessages-legacy-1",
        type: "addMessages",
        params: {
          conversationId: "conv-legacy",
          messages: [
            {
              messageUuid: "uuid-legacy-1",
              role: "human",
              content: `token ${RAW_SECRET}`,
              timestamp: now,
            },
          ],
        },
        attempts: 1,
        nextRetryAt: now,
        createdAt: now,
      },
      {
        id: "addMessage-legacy-2",
        type: "addMessage",
        params: {
          conversationId: "conv-legacy",
          messageUuid: "uuid-legacy-2",
          role: "human",
          content: `again ${RAW_SECRET}`,
          timestamp: now,
        },
        attempts: 0,
        nextRetryAt: now,
        createdAt: now,
      },
    ]),
  );
  return file;
}

test("legacy raw retry operations are discarded from memory and disk on load", () => {
  const file = legacyQueueFile();
  const queue = new RetryQueue({ persistPath: file, onLog: () => {} });
  try {
    expect(queue.getQueueSize()).toBe(0);
    expect(readFileSync(file, "utf-8")).not.toContain(RAW_SECRET);
  } finally {
    queue.stop();
  }
});

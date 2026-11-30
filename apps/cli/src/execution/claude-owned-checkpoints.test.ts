import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_CLAUDE_CHECKPOINTS,
  readClaudeCheckpoint,
  writeClaudeCheckpoint,
} from "./claude-owned-checkpoints.js";

const directory = mkdtempSync(join(tmpdir(), "owned-claude-checkpoints-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

test("a stored Claude session id belongs to one conversation epoch", () => {
  const sessionId = crypto.randomUUID();
  writeClaudeCheckpoint(directory, "conversation", {
    epoch: 2,
    sessionId,
    cwd: "/fixture",
  });
  expect(readClaudeCheckpoint(directory, "conversation", 2)).toEqual({
    epoch: 2,
    sessionId,
    cwd: "/fixture",
  });
  expect(readClaudeCheckpoint(directory, "conversation", 3)).toBeUndefined();
  expect(readClaudeCheckpoint(directory, "other", 2)).toBeUndefined();
});

test("the store keeps at most its cap of conversations", () => {
  for (let index = 0; index < MAX_CLAUDE_CHECKPOINTS + 5; index++)
    writeClaudeCheckpoint(directory, `conversation-${index}`, {
      epoch: 1,
      sessionId: crypto.randomUUID(),
      cwd: "/fixture",
    });
  expect(
    readdirSync(directory).filter((name) => name.endsWith(".json")).length,
  ).toBe(MAX_CLAUDE_CHECKPOINTS);
  expect(
    readClaudeCheckpoint(
      directory,
      `conversation-${MAX_CLAUDE_CHECKPOINTS + 4}`,
      1,
    ),
  ).toBeDefined();
});

test("the cap never evicts the checkpoint of an open conversation", () => {
  const open = crypto.randomUUID();
  writeClaudeCheckpoint(directory, "open-conversation", {
    epoch: 1,
    sessionId: open,
    cwd: "/fixture",
  });
  for (let index = 0; index < MAX_CLAUDE_CHECKPOINTS + 5; index++)
    writeClaudeCheckpoint(
      directory,
      `later-${index}`,
      { epoch: 1, sessionId: crypto.randomUUID(), cwd: "/fixture" },
      ["open-conversation"],
    );
  expect(
    readClaudeCheckpoint(directory, "open-conversation", 1)?.sessionId,
  ).toBe(open);
});

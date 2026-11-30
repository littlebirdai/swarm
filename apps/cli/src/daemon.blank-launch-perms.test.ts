import { expect, test } from "bun:test";
import { buildBlankLaunchArgs } from "./daemon.js";

test("L1 blank Claude launches in default mode with the assigned session id", () => {
  const id = "0b6c1d52-0000-4000-8000-000000000001";
  expect(buildBlankLaunchArgs("claude", null, id)).toEqual([
    "--permission-mode",
    "default",
    "--session-id",
    id,
  ]);
});

test.each([
  "codex",
  "cursor",
  "gemini",
  "opencode",
  "pi",
  "grok",
  "muse",
  "antigravity",
] as const)("L2–L4 a blank %s launch has no bypass flags", (agent) =>
  expect(buildBlankLaunchArgs(agent, null)).toEqual([]),
);

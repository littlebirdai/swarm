import { expect, test } from "bun:test";
import { claudeBackendFact } from "./lib/claude-backend.rules";

const row = (fields: Record<string, unknown>) =>
  ({ _id: "conv", ...fields }) as Parameters<typeof claudeBackendFact>[0];

test.each([
  ["a legacy Claude session in a pane", {}, [], null],
  ["a legacy Claude session in an SDK host", {}, ["conv"], "sdk"],
  [
    "a fenced Claude session",
    { agent_type: "claude_code", execution_protocol_state: "fenced" },
    [],
    "sdk",
  ],
  [
    "a fenced session with no agent type",
    { execution_protocol_state: "fenced" },
    [],
    "sdk",
  ],
  [
    "a Claude session still quiescing to the fence",
    { agent_type: "claude_code", execution_protocol_state: "legacy-quiescing" },
    [],
    null,
  ],
  [
    "a fenced Codex session",
    { agent_type: "codex", execution_protocol_state: "fenced" },
    [],
    null,
  ],
] as const)("%s reports backend %#", (_label, fields, sdk, expected) => {
  expect(claudeBackendFact(row(fields), new Set(sdk))).toBe(expected);
});

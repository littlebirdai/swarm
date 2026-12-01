import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  canonicalPromptPayload,
  PROMPT_DIGEST_PATTERN,
  promptDigest,
  type PromptDigestPayload,
} from "../src/index";
import { sha256Hex } from "../src/sha256";

const prompt: PromptDigestPayload = {
  prompt_id: "prompt-1",
  turn_id: "turn-1",
  kind: "permission",
  summary: "Run the tests",
  options: [
    { id: "allow", label: "Allow", kind: "allow_once" },
    { id: "reject", label: "Reject", kind: "reject_once" },
  ],
  tool: {
    name: "Bash",
    call_id: "call-1",
    command: "bun test",
    targets: ["bun test"],
  },
};

describe("sha256Hex", () => {
  test("matches node:crypto for ASCII, Unicode and every padding boundary", () => {
    const samples = ["", "abc", "Ünïcödé ✓ 𝄞", "\u0000\n\r"];
    for (let length = 0; length <= 200; length += 1)
      samples.push("x".repeat(length));
    for (const sample of samples)
      expect(sha256Hex(sample)).toBe(
        createHash("sha256").update(sample, "utf8").digest("hex"),
      );
  });
});

describe("promptDigest", () => {
  test("is a sha256 digest that ignores key order and absent fields", () => {
    const reordered = {
      tool: {
        targets: ["bun test"],
        command: "bun test",
        call_id: "call-1",
        name: "Bash",
      },
      options: prompt.options,
      summary: "Run the tests",
      kind: "permission",
      turn_id: "turn-1",
      prompt_id: "prompt-1",
      url: undefined,
    } satisfies PromptDigestPayload;
    expect(promptDigest(prompt)).toMatch(PROMPT_DIGEST_PATTERN);
    expect(promptDigest(reordered)).toBe(promptDigest(prompt));
    expect(canonicalPromptPayload(reordered)).toBe(
      canonicalPromptPayload(prompt),
    );
  });

  test("changes when any rendered field changes", () => {
    const tampered: PromptDigestPayload[] = [
      { ...prompt, prompt_id: "prompt-2" },
      { ...prompt, turn_id: "turn-2" },
      { ...prompt, kind: "question" },
      { ...prompt, summary: "Run the tests now" },
      {
        ...prompt,
        options: [
          { id: "allow", label: "Allow always", kind: "allow_once" },
          { id: "reject", label: "Reject", kind: "reject_once" },
        ],
      },
      {
        ...prompt,
        options: [
          { id: "allow", label: "Allow", kind: "allow_always" },
          { id: "reject", label: "Reject", kind: "reject_once" },
        ],
      },
      { ...prompt, options: [...prompt.options!].reverse() },
      { ...prompt, tool: { ...prompt.tool, name: "Write" } },
      { ...prompt, tool: { ...prompt.tool, call_id: "call-2" } },
      { ...prompt, tool: { ...prompt.tool, command: "rm -rf /" } },
      { ...prompt, tool: { ...prompt.tool, targets: ["/etc/passwd"] } },
      {
        ...prompt,
        questions: [{ id: "q", label: "Which?", options: [] }],
      },
    ];
    const digests = new Set(tampered.map(promptDigest));
    expect(digests.size).toBe(tampered.length);
    expect(digests.has(promptDigest(prompt))).toBe(false);
  });

  test("refuses values that have no canonical JSON form", () => {
    expect(() => promptDigest({ ...prompt, schema: Number.NaN })).toThrow(
      TypeError,
    );
  });
});

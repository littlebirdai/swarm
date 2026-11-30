import { expect, test } from "bun:test";
import {
  ingestRetainedWeight,
  validateIngestBounds,
} from "./ingestTransport.js";
import { validIngestJob } from "./ingestTypes.js";

test("ingest accounting includes Unicode text and yields between large batches", async () => {
  let checkpoints = 0;
  const content = "a".repeat(8191) + "🫠" + "b".repeat(300_000);
  const weight = await ingestRetainedWeight({ content }, () => checkpoints++);
  expect(weight).toBeGreaterThan(2 * Buffer.byteLength(content));
  expect(checkpoints).toBeGreaterThan(2);
  const nested: unknown = Array.from({ length: 129 }).reduce(
    (child) => [child],
    "",
  );
  await expect(validateIngestBounds(nested)).rejects.toThrow("nesting");
});

test("ingest jobs reject a malformed database identity", () => {
  expect(
    validIngestJob({
      client: "claude",
      file: "/tmp/fixture",
      sessionId: "full-id",
      generation: "g",
      identity: {
        dev: 0,
        ino: 1,
        size: 1,
        birthtimeMs: 0,
        mtimeMs: 0,
        ctimeMs: 0,
      },
      walIdentity: { size: 1 },
      offset: 0,
    }),
  ).toBe(false);
});

import { test, expect } from "bun:test";
import { SyncService } from "./syncService.js";
import { mapMessageForSync } from "./workers/prepared-sync.js";

test("sync preparation redacts all text fields and bounds the wire message", async () => {
  const prepare = (msg: any) => mapMessageForSync(msg, false);
  const token = "ghp_" + "A".repeat(36);
  const contents = [
    "ordinary text",
    "",
    "x".repeat(99990) +
      "-----BEGIN PRIVATE KEY-----\n" +
      "A".repeat(40000) +
      "\n-----END PRIVATE KEY-----tail",
    "x".repeat(49990) + " API_KEY=" + "a".repeat(10000) + "1",
    "x".repeat(8190) + " " + token,
    "😀".repeat(49999) + "x😀tail",
  ];
  const raw = contents.map((content, index) => ({
    uuid: String(index),
    role: "user",
    content,
    thinking: content,
    timestamp: index,
    toolCalls: [
      {
        id: "tool",
        name: "read",
        input: { text: content, [token]: 1, ["ghp_" + "B".repeat(36)]: 2 },
      },
    ],
    toolResults: [{ toolUseId: "tool", content, isError: false }],
  }));
  const original = JSON.stringify(raw);
  const service = new SyncService({
    convexUrl: "http://localhost:0",
    authToken: "fixture",
  });
  const sent: unknown[] = [];
  (service as any).mutate = async (_name: string, args: any) => {
    sent.push(...args.messages);
    return {
      inserted: args.messages.length,
      ids: args.messages.map((m: any) => m.message_uuid),
    };
  };
  await service.addMessages({
    conversationId: "fixture",
    messages: raw.map(prepare),
  });
  expect(sent).toHaveLength(raw.length);
  const output = JSON.stringify(sent);
  expect(output).not.toContain(token);
  expect(output).not.toContain("BEGIN PRIVATE KEY");
  expect(output).toContain("truncated");
  expect(JSON.stringify(raw)).toBe(original);
});

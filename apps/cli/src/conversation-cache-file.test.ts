import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createConversationCacheFile } from "./conversation-cache-file.js";

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "conversation-cache-file-"));
  file = path.join(dir, "conversations.json");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const onDisk = () => JSON.parse(fs.readFileSync(file, "utf8"));
const noLog = (line: string) => {
  throw new Error(line);
};

test("a saved mapping is read back before and after its write lands", async () => {
  const cache = createConversationCacheFile(file, noLog);
  const first = cache.read();
  first["session-a"] = "conv-a";
  cache.save(first);
  expect(cache.read()["session-a"]).toBe("conv-a");
  await cache.idle();
  expect(fs.readFileSync(file, "utf8")).toBe('{"session-a":"conv-a"}');
  expect(cache.read()).toBe(first);
});

test("concurrent saves coalesce to the latest cache", async () => {
  const cache = createConversationCacheFile(file, noLog);
  for (let i = 0; i < 200; i++) {
    const current = cache.read();
    current[`session-${i}`] = `conv-${i}`;
    cache.save(current);
  }
  await cache.idle();
  expect(Object.keys(onDisk())).toHaveLength(200);
  expect(fs.readdirSync(dir)).toEqual(["conversations.json"]);
});

test("a write from another process replaces the memo once this process has nothing unsaved", async () => {
  const cache = createConversationCacheFile(file, noLog);
  cache.save({ "session-a": "conv-a" });
  await cache.idle();
  fs.writeFileSync(file, JSON.stringify({ "session-b": "conv-b", pad: "x" }));
  expect(cache.read()).toEqual({ "session-b": "conv-b", pad: "x" });
});

test("the exit flush writes a save that has not landed yet", () => {
  const cache = createConversationCacheFile(file, noLog);
  cache.save({ "session-a": "conv-a" });
  cache.flushSync();
  expect(onDisk()).toEqual({ "session-a": "conv-a" });
});

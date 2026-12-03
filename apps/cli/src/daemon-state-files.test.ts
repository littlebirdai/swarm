import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  createCoalescedFileWriter,
  createConversationCacheFile,
  createDaemonStateFile,
} from "./daemon-state-files.js";

let dir: string;
let file: string;
let stateFile: string;
let cacheFile: string;
const logged: string[] = [];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-state-files-"));
  file = path.join(dir, "state.json");
  stateFile = path.join(dir, "daemon.state");
  cacheFile = path.join(dir, "conversations.json");
  logged.length = 0;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const stateOnDisk = () => JSON.parse(fs.readFileSync(stateFile, "utf8"));
const cacheOnDisk = () => JSON.parse(fs.readFileSync(cacheFile, "utf8"));
const noLog = (line: string) => {
  throw new Error(line);
};
const settleMicrotasks = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

test("a burst of writes runs one write in flight and one follow-up with the latest value", async () => {
  const rendered: number[] = [];
  const writer = createCoalescedFileWriter(file);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const first = writer.write(async () => {
    rendered.push(0);
    await held;
    return JSON.stringify({ n: 0 });
  });
  while (rendered.length === 0)
    await new Promise((resolve) => setImmediate(resolve));
  const writes = Array.from({ length: 49 }, (_, i) =>
    writer.write(() => {
      rendered.push(i + 1);
      return JSON.stringify({ n: i + 1 });
    }),
  );
  expect(writer.dirty()).toBe(true);
  release();
  await Promise.all([first, ...writes]);
  expect(rendered).toEqual([0, 49]);
  expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ n: 49 });
  expect(writer.dirty()).toBe(false);
  expect(fs.readdirSync(dir)).toEqual(["state.json"]);
});

test("a reader never sees a partial file while writes replace it", async () => {
  const writer = createCoalescedFileWriter(file);
  const big = (n: number) =>
    JSON.stringify({ n, rows: Array.from({ length: 20_000 }, (_, i) => i) });
  fs.writeFileSync(file, big(-1));
  let reads = 0;
  for (let n = 0; n < 20; n++) {
    const pending = writer.write(() => big(n));
    while (writer.dirty()) {
      expect(JSON.parse(fs.readFileSync(file, "utf8")).rows).toHaveLength(
        20_000,
      );
      reads++;
      await new Promise((resolve) => setImmediate(resolve));
    }
    await pending;
  }
  expect(reads).toBeGreaterThan(0);
  expect(JSON.parse(fs.readFileSync(file, "utf8")).n).toBe(19);
});

test("writes requested in one turn of the loop collapse into one write", async () => {
  const rendered: number[] = [];
  const writer = createCoalescedFileWriter(file);
  await Promise.all(
    [1, 2, 3].map((n) =>
      writer.write(() => {
        rendered.push(n);
        return JSON.stringify({ n });
      }),
    ),
  );
  expect(rendered).toEqual([3]);
  expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ n: 3 });
});

test("a failed write reports the error, keeps the old file and lets the next write land", async () => {
  const errors: unknown[] = [];
  const writer = createCoalescedFileWriter(file, {
    onError: (err) => errors.push(err),
  });
  fs.writeFileSync(file, '{"ok":1}');
  await writer.write(() => {
    throw new Error("render failed");
  });
  expect(errors).toHaveLength(1);
  expect(fs.readFileSync(file, "utf8")).toBe('{"ok":1}');
  await writer.write(() => '{"ok":2}');
  expect(fs.readFileSync(file, "utf8")).toBe('{"ok":2}');
});

test("writeSync drops the queued render and publishes the given text at once", async () => {
  const rendered: string[] = [];
  const writer = createCoalescedFileWriter(file, { mode: 0o600 });
  const queued = writer.write(() => {
    rendered.push("queued");
    return '{"v":"queued"}';
  });
  writer.writeSync('{"v":"exit"}');
  expect(fs.readFileSync(file, "utf8")).toBe('{"v":"exit"}');
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  await queued;
  await writer.idle();
  expect(rendered).toEqual([]);
  expect(fs.readFileSync(file, "utf8")).toBe('{"v":"exit"}');
});

test("a save is readable at once and lands as compact JSON beside fields another process wrote", async () => {
  fs.writeFileSync(stateFile, JSON.stringify({ authExpired: true }));
  const state = createDaemonStateFile(stateFile, (line) => logged.push(line));
  state.save({ connected: true });
  expect(state.read()).toMatchObject({ authExpired: true, connected: true });
  await state.idle();
  const text = fs.readFileSync(stateFile, "utf8");
  expect(text).not.toContain("\n");
  expect(JSON.parse(text)).toMatchObject({
    authExpired: true,
    connected: true,
    timestamp: expect.any(Number),
  });
  expect(fs.statSync(stateFile).mode & 0o777).toBe(0o600);
  expect(logged).toEqual([]);
});

test("a burst of saves coalesces and keeps every field of every save", async () => {
  const state = createDaemonStateFile(stateFile, (line) => logged.push(line));
  for (let i = 0; i < 100; i++)
    state.save({
      lastWatchdogCheck: i,
      ...(i === 3 ? { connected: true } : {}),
    });
  await state.idle();
  expect(stateOnDisk()).toMatchObject({
    lastWatchdogCheck: 99,
    connected: true,
  });
  expect(fs.readdirSync(dir)).toEqual(["daemon.state"]);
});

test("a write another process makes during the burst survives the next save", async () => {
  const state = createDaemonStateFile(stateFile, (line) => logged.push(line));
  state.save({ connected: true });
  await state.idle();
  fs.writeFileSync(
    stateFile,
    JSON.stringify({ ...stateOnDisk(), removedBy: "team-a" }),
  );
  state.save({ watchdogRestarts: 2 });
  await state.idle();
  expect(stateOnDisk()).toMatchObject({
    connected: true,
    removedBy: "team-a",
    watchdogRestarts: 2,
  });
});

test("the exit flush writes saves that have not landed yet", () => {
  const state = createDaemonStateFile(stateFile, (line) => logged.push(line));
  state.save({ lastSelfHealRestart: 1234 });
  state.flushSync();
  expect(stateOnDisk()).toMatchObject({ lastSelfHealRestart: 1234 });
});

test("a failed write keeps the save for the next attempt", async () => {
  fs.mkdirSync(stateFile);
  const state = createDaemonStateFile(stateFile, (line) => logged.push(line));
  state.save({ connected: true });
  await state.idle();
  expect(logged.length).toBe(1);
  expect(state.read({ fresh: true })).toMatchObject({ connected: true });
  fs.rmdirSync(stateFile);
  state.save({ watchdogRestarts: 1 });
  await state.idle();
  expect(stateOnDisk()).toMatchObject({ connected: true, watchdogRestarts: 1 });
});

test("a saved mapping is read back before and after its write lands", async () => {
  const cache = createConversationCacheFile(cacheFile, noLog);
  const first = cache.read();
  first["session-a"] = "conv-a";
  cache.save(first);
  expect(cache.read()["session-a"]).toBe("conv-a");
  await cache.idle();
  expect(fs.readFileSync(cacheFile, "utf8")).toBe('{"session-a":"conv-a"}');
  expect(cache.read()).toBe(first);
});

test("concurrent saves coalesce to the latest cache", async () => {
  const cache = createConversationCacheFile(cacheFile, noLog);
  for (let i = 0; i < 200; i++) {
    const current = cache.read();
    current[`session-${i}`] = `conv-${i}`;
    cache.save(current);
  }
  await cache.idle();
  expect(Object.keys(cacheOnDisk())).toHaveLength(200);
  expect(fs.readdirSync(dir)).toEqual(["conversations.json"]);
});

test("a write from another process replaces the memo once this process has nothing unsaved", async () => {
  const cache = createConversationCacheFile(cacheFile, noLog);
  cache.save({ "session-a": "conv-a" });
  await cache.idle();
  fs.writeFileSync(
    cacheFile,
    JSON.stringify({ "session-b": "conv-b", pad: "x" }),
  );
  expect(cache.read()).toEqual({ "session-b": "conv-b", pad: "x" });
});

test("the exit flush writes a save that has not landed yet", () => {
  const cache = createConversationCacheFile(cacheFile, noLog);
  cache.save({ "session-a": "conv-a" });
  cache.flushSync();
  expect(cacheOnDisk()).toEqual({ "session-a": "conv-a" });
});

test("a write in flight when writeSync lands is discarded and leaves no temp file", async () => {
  const writer = createCoalescedFileWriter(file);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let started = false;
  const inFlight = writer.write(async () => {
    started = true;
    await held;
    return '{"v":"old"}';
  });
  while (!started) await new Promise((resolve) => setImmediate(resolve));
  writer.writeSync('{"v":"flushed"}');
  release();
  await inFlight;
  await writer.idle();
  expect(fs.readFileSync(file, "utf8")).toBe('{"v":"flushed"}');
  expect(fs.readdirSync(dir)).toEqual(["state.json"]);
  await writer.write(() => '{"v":"later"}');
  expect(fs.readFileSync(file, "utf8")).toBe('{"v":"later"}');
});

test("an onError that throws does not stop later writes", async () => {
  const writer = createCoalescedFileWriter(file, {
    onError: () => {
      throw new Error("logger failed");
    },
  });
  await writer.write(() => {
    throw new Error("render failed");
  });
  await writer.idle();
  expect(writer.dirty()).toBe(false);
  await writer.write(() => '{"ok":1}');
  expect(fs.readFileSync(file, "utf8")).toBe('{"ok":1}');
});

test("the exit flush writes a save whose async write failed", async () => {
  fs.mkdirSync(stateFile);
  const state = createDaemonStateFile(stateFile, (line) => logged.push(line));
  state.save({ connected: true });
  await state.idle();
  expect(logged.length).toBe(1);
  fs.rmdirSync(stateFile);
  state.flushSync();
  expect(stateOnDisk()).toMatchObject({ connected: true });
});

test("a daemon state write in flight during the exit flush does not overwrite it", async () => {
  const state = createDaemonStateFile(stateFile, (line) => logged.push(line));
  state.save({ lastWatchdogCheck: 1 });
  await settleMicrotasks();
  state.save({ lastWatchdogCheck: 2 });
  state.flushSync();
  expect(stateOnDisk()).toMatchObject({ lastWatchdogCheck: 2 });
  await state.idle();
  expect(stateOnDisk()).toMatchObject({ lastWatchdogCheck: 2 });
  expect(fs.readdirSync(dir)).toEqual(["daemon.state"]);
  expect(logged).toEqual([]);
});

test("the exit flush writes a conversation cache save whose async write failed", async () => {
  fs.mkdirSync(cacheFile);
  const cache = createConversationCacheFile(cacheFile, (line) =>
    logged.push(line),
  );
  cache.save({ "session-a": "conv-a" });
  await cache.idle();
  expect(logged.length).toBe(1);
  fs.rmdirSync(cacheFile);
  cache.flushSync();
  expect(cacheOnDisk()).toEqual({ "session-a": "conv-a" });
});

test("a conversation cache write in flight during the exit flush does not overwrite it", async () => {
  const cache = createConversationCacheFile(cacheFile, noLog);
  cache.save({ "session-a": "conv-a" });
  await settleMicrotasks();
  cache.save({ "session-a": "conv-a", "session-b": "conv-b" });
  cache.flushSync();
  await cache.idle();
  expect(cacheOnDisk()).toEqual({
    "session-a": "conv-a",
    "session-b": "conv-b",
  });
  expect(cache.read()).toEqual({
    "session-a": "conv-a",
    "session-b": "conv-b",
  });
  expect(fs.readdirSync(dir)).toEqual(["conversations.json"]);
});

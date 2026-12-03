import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createCoalescedFileWriter } from "./coalesced-file-writer.js";

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "coalesced-writer-"));
  file = path.join(dir, "state.json");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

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

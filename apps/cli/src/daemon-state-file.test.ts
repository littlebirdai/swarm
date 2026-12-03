import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createDaemonStateFile } from "./daemon-state-file.js";

let dir: string;
let file: string;
const logged: string[] = [];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-state-file-"));
  file = path.join(dir, "daemon.state");
  logged.length = 0;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const onDisk = () => JSON.parse(fs.readFileSync(file, "utf8"));

test("a save is readable at once and lands as compact JSON beside fields another process wrote", async () => {
  fs.writeFileSync(file, JSON.stringify({ authExpired: true }));
  const state = createDaemonStateFile(file, (line) => logged.push(line));
  state.save({ connected: true });
  expect(state.read()).toMatchObject({ authExpired: true, connected: true });
  await state.idle();
  const text = fs.readFileSync(file, "utf8");
  expect(text).not.toContain("\n");
  expect(JSON.parse(text)).toMatchObject({
    authExpired: true,
    connected: true,
    timestamp: expect.any(Number),
  });
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(logged).toEqual([]);
});

test("a burst of saves coalesces and keeps every field of every save", async () => {
  const state = createDaemonStateFile(file, (line) => logged.push(line));
  for (let i = 0; i < 100; i++)
    state.save({
      lastWatchdogCheck: i,
      ...(i === 3 ? { connected: true } : {}),
    });
  await state.idle();
  expect(onDisk()).toMatchObject({ lastWatchdogCheck: 99, connected: true });
  expect(fs.readdirSync(dir)).toEqual(["daemon.state"]);
});

test("a write another process makes during the burst survives the next save", async () => {
  const state = createDaemonStateFile(file, (line) => logged.push(line));
  state.save({ connected: true });
  await state.idle();
  fs.writeFileSync(file, JSON.stringify({ ...onDisk(), removedBy: "team-a" }));
  state.save({ watchdogRestarts: 2 });
  await state.idle();
  expect(onDisk()).toMatchObject({
    connected: true,
    removedBy: "team-a",
    watchdogRestarts: 2,
  });
});

test("the exit flush writes saves that have not landed yet", () => {
  const state = createDaemonStateFile(file, (line) => logged.push(line));
  state.save({ lastSelfHealRestart: 1234 });
  state.flushSync();
  expect(onDisk()).toMatchObject({ lastSelfHealRestart: 1234 });
});

test("a failed write keeps the save for the next attempt", async () => {
  fs.mkdirSync(file);
  const state = createDaemonStateFile(file, (line) => logged.push(line));
  state.save({ connected: true });
  await state.idle();
  expect(logged.length).toBe(1);
  expect(state.read({ fresh: true })).toMatchObject({ connected: true });
  fs.rmdirSync(file);
  state.save({ watchdogRestarts: 1 });
  await state.idle();
  expect(onDisk()).toMatchObject({ connected: true, watchdogRestarts: 1 });
});

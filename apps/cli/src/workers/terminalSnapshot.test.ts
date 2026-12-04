import { expect, test } from "bun:test";
import { patchEnv } from "@swarm/test-helpers/patchEnv";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import {
  configureDaemonWorkers,
  closeDaemonWorkers,
  activeProbeWorker,
  resetDaemonWorkersForTest,
} from "./bridge.js";
import { encodeFrame } from "./protocol.js";
import {
  handleTerminalHttp,
  terminalSessionSnapshot,
} from "../terminal/terminalServer.js";
test("actual terminal HTTP handler never awaits a probe and never turns a probe timeout into an empty fleet", async () => {
  let reply!: (failed?: boolean) => void;
  await configureDaemonWorkers({
    probe: {
      invocation: { command: "synthetic-private-worker", args: [] },
      spawnChild() {
        const child = Object.assign(new EventEmitter(), {
          pid: 999999,
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
        });
        child.stdin.on("data", (chunk) => {
          const f = JSON.parse(chunk.toString());
          if (f.operation === "ping") {
            queueMicrotask(() =>
              child.stdout.write(
                encodeFrame({
                  v: 1,
                  kind: "probe",
                  type: "result",
                  id: f.id,
                  operation: "ping",
                  result: "pong",
                }),
              ),
            );
            return;
          }
          expect(f.payload.operation).toBe("tmux");
          expect(f.payload.args[0]).toBe("list-sessions");
          reply = (failed = false) =>
            child.stdout.write(
              encodeFrame({
                v: 1,
                kind: "probe",
                type: "result",
                id: f.id,
                operation: "read",
                result: {
                  status: failed ? null : 0,
                  code: failed ? "ETIMEDOUT" : undefined,
                  signal: failed ? "SIGKILL" : null,
                  killed: failed,
                  stdout: failed ? "" : "cast-term-still-alive|1|0|sh|/tmp\n",
                  stderr: "",
                },
              }),
            );
        });
        return child as unknown as ChildProcess;
      },
      killChild() {},
    },
  });
  const host = activeProbeWorker()!;
  // The preload's tmux dir is shared by every file a --parallel worker runs, and a
  // session server another file left there turns this listing into a fleet of them.
  const tmuxDir = fs.mkdtempSync(path.join(os.tmpdir(), "term-snap-"));
  const server = http.createServer((req, res) => {
    handleTerminalHttp(req, res, { token: "fixture", log() {} });
  });
  const restoreEnv = patchEnv({ TMUX_TMPDIR: tmuxDir });
  try {
    terminalSessionSnapshot.invalidate();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/term/sessions`;
    const get = () =>
      fetch(url, {
        headers: {
          Origin: "https://swarm.littlebird.ai",
          Authorization: "Bearer fixture",
        },
        signal: AbortSignal.timeout(1000),
      });
    const cold = await get();
    expect(cold.status).toBe(503);
    expect(await cold.json()).toMatchObject({ unavailable: true });
    expect(host.state.pending).toBe(1);
    reply();
    await terminalSessionSnapshot.refresh();
    const good = await get();
    expect(good.status).toBe(200);
    expect((await good.json()).sessions[0].name).toBe("cast-term-still-alive");
    const refresh = terminalSessionSnapshot.refresh();
    reply(true);
    await refresh;
    expect((await (await get()).json()).sessions[0].name).toBe(
      "cast-term-still-alive",
    );
    terminalSessionSnapshot.invalidate();
    const unavailable = await get();
    expect(unavailable.status).toBe(503);
    expect((await unavailable.json()).sessions).toBeUndefined();
    reply(true);
    await terminalSessionSnapshot.refresh();
  } finally {
    restoreEnv();
    try {
      await closeDaemonWorkers();
      resetDaemonWorkersForTest();
      terminalSessionSnapshot.invalidate();
      if (server.listening)
        await new Promise<void>((r) => server.close(() => r()));
    } finally {
      fs.rmSync(tmuxDir, { recursive: true, force: true });
    }
  }
});

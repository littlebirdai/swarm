import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { buildBootGraph, staticImportSpecifiers } from "./bench/bootGraph.js";

test("the supervisor is absent from the CLI startup graph and loads once after the hook server starts", async () => {
  const daemonPath = new URL("./daemon.ts", import.meta.url);
  const daemon = await Bun.file(daemonPath).text();
  const opener = await Bun.file(
    new URL("./supervisor-bus.ts", import.meta.url),
  ).text();
  const load = 'import("@codecast/edge-supervisor").then(';
  expect(daemon.split(load)).toHaveLength(1);
  expect(opener.split(load)).toHaveLength(2);
  const heartbeat = await Bun.file(
    new URL("./daemon-heartbeat.ts", import.meta.url),
  ).text();
  expect(heartbeat.split(load)).toHaveLength(1);
  const beat = heartbeat.slice(
    heartbeat.indexOf("async function sendHeartbeat("),
    heartbeat.indexOf(
      "resetAuthFailureCount();",
      heartbeat.indexOf("async function sendHeartbeat("),
    ),
  );
  expect(beat).toContain("heartbeatSupervisor().connect({");
  const main = daemon.slice(daemon.indexOf("async function main("));
  const firstOpen = Math.min(
    ...["sharedSupervisorBus(", "loadSupervisor("]
      .map((call) => main.indexOf(call))
      .filter((at) => at >= 0),
  );
  expect(firstOpen).toBeGreaterThan(
    main.indexOf("hookServer = startHookServer("),
  );
  expect(
    staticImportSpecifiers(daemon).filter((specifier) =>
      /@codecast\/edge-(?:client|contract|supervisor)/.test(specifier),
    ),
  ).toEqual([]);
  const graph = buildBootGraph(
    fileURLToPath(new URL("./index.ts", import.meta.url)),
  );
  expect(
    [...graph.nodes.keys()].some((path) =>
      path.includes("/packages/edge-supervisor/"),
    ),
  ).toBe(false);
}, 20_000);

test("an exit during boot runs the shutdown, and the wedge exit is armed only when boot ends", async () => {
  const daemon = await Bun.file(new URL("./daemon.ts", import.meta.url)).text();
  const main = daemon.slice(
    daemon.indexOf("async function main(): Promise<void> {"),
  );
  const shutdownAssigned = main.indexOf("daemonShutdown = shutdown;");
  const firstExitUse = main.indexOf("exitAfterSupervisorFailure,");
  const supervisorStart = main.indexOf("heartbeatSupervisor.start(");
  const armed = main.indexOf("heartbeatSupervisor.armWatchdog();");
  const lastBootStep = main.lastIndexOf("setupCommandSubscription();");
  expect(shutdownAssigned).toBeGreaterThan(0);
  expect(firstExitUse).toBeGreaterThan(shutdownAssigned);
  expect(supervisorStart).toBeGreaterThan(shutdownAssigned);
  expect(main.split("heartbeatSupervisor.armWatchdog();")).toHaveLength(2);
  expect(armed).toBeGreaterThan(lastBootStep);
  expect(lastBootStep).toBeGreaterThan(supervisorStart);
});

test("every boot await after the shutdown is set is followed by the boot stop check", async () => {
  const daemon = await Bun.file(new URL("./daemon.ts", import.meta.url)).text();
  const lines = daemon.split("\n");
  const from = lines.indexOf("  daemonShutdown = shutdown;");
  const to = lines.indexOf("  heartbeatSupervisor.armWatchdog();");
  expect(from).toBeGreaterThan(0);
  expect(to).toBeGreaterThan(from);
  const check = /^ {2}if \(bootStop\.stopped\(.*\)\) return;$/;
  const statementStart = (line: string) => /^ {2}\S/.test(line);
  const awaitsAt: number[] = [];
  for (let i = from + 1; i < to; i++) {
    const line = lines[i]!;
    const startsWithAwait =
      /^ {2}(?:(?:const|let) [^=]+= )?await\b/.test(line) ||
      (line === "  if (" && /^ {4}!?\(?await\b/.test(lines[i + 1] ?? ""));
    if (startsWithAwait) awaitsAt.push(i);
  }
  expect(awaitsAt.length).toBeGreaterThanOrEqual(3);
  for (const at of awaitsAt) {
    let next = at + 1;
    while (next < to && !statementStart(lines[next]!)) next++;
    while (next < to && /^ {2}[)}]/.test(lines[next]!)) {
      next++;
      while (next < to && !statementStart(lines[next]!)) next++;
    }
    expect({ await: lines[at], next: lines[next] }).toEqual({
      await: lines[at],
      next: expect.stringMatching(check),
    });
  }
  const tryLine = lines.findIndex(
    (line, i) =>
      i > from &&
      line === "  try {" &&
      lines[i + 1]?.trim() === "codexAppServerInstance.start();",
  );
  expect(tryLine).toBeGreaterThan(from);
  expect(lines[tryLine - 1]).toMatch(check);
  expect(lines).toContain(
    "  if (bootStop.stopped(() => startedFenced.fencedRuntime.stop())) return;",
  );
  const shutdownBody = daemon.slice(
    daemon.indexOf("const runShutdown = async"),
    daemon.indexOf("daemonShutdown = shutdown;"),
  );
  expect(shutdownBody.indexOf("await bootStop.settled();")).toBeGreaterThan(0);
  expect(shutdownBody.indexOf("await bootStop.settled();")).toBeLessThan(
    shutdownBody.indexOf("releasePidFileIfOwned(PID_FILE, process.pid)) {"),
  );
  expect(lines[to - 2]).toMatch(check);
  expect(lines[to - 1]).toBe("  setupCommandSubscription();");
});

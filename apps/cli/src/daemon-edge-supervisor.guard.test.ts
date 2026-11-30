import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { buildBootGraph, staticImportSpecifiers } from "./bench/bootGraph.js";

test("the supervisor is absent from the CLI startup graph and loads once after the hook server starts", async () => {
  const daemonPath = new URL("./daemon.ts", import.meta.url);
  const daemon = await Bun.file(daemonPath).text();
  const load = 'import("@codecast/edge-supervisor").then(';
  expect(daemon.split(load)).toHaveLength(2);
  const beat = daemon.slice(
    daemon.indexOf("async function sendHeartbeat("),
    daemon.indexOf(
      "resetAuthFailureCount();",
      daemon.indexOf("async function sendHeartbeat("),
    ),
  );
  expect(beat).toContain("heartbeatSupervisor.connect({");
  expect(daemon.indexOf(load)).toBeGreaterThan(
    daemon.indexOf("hookServer = startHookServer("),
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

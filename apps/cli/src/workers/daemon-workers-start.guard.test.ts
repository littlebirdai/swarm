import { expect, test } from "bun:test";

test("the daemon starts its worker hosts at boot with no setting", async () => {
  const daemon = await Bun.file(
    new URL("../daemon.ts", import.meta.url),
  ).text();
  const boot = daemon.indexOf("await waitForConfig();");
  const redaction = daemon.indexOf("startKnownValueRedaction({");
  const start = daemon.indexOf("void configureDaemonWorkers()");
  expect(boot).toBeGreaterThan(0);
  expect(start).toBeGreaterThan(boot);
  expect(redaction).toBeGreaterThan(0);
  expect(redaction).toBeLessThan(start);
  expect(daemon).not.toMatch(
    /await (?:configureDaemonWorkers\(|workersReady|afterWorkerActivation)/,
  );
  const active = daemon.indexOf("workerActive.resolve();", boot);
  expect(active).toBeGreaterThan(daemon.indexOf("onActive: () => {", boot));
  expect(daemon).toMatch(
    /afterWorkerActivation\(\(\) =>\s+syncUnsyncedFiles\("Startup scan"\)/,
  );
  expect(daemon).toContain("workerActive.promise.then(() => {");
  expect(start).toBeLessThan(
    daemon.indexOf("heartbeatSupervisor.start(", start),
  );
  expect(daemon.split("configureDaemonWorkers(")).toHaveLength(2);
});

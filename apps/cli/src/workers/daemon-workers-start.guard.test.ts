import { expect, test } from "bun:test";

test("the daemon starts its worker hosts at boot with no setting", async () => {
  const daemon = await Bun.file(
    new URL("../daemon.ts", import.meta.url),
  ).text();
  const boot = daemon.indexOf("await waitForConfig();");
  const redaction = daemon.indexOf("startKnownValueRedaction({");
  const start = daemon.indexOf("const workersReady = configureDaemonWorkers()");
  expect(boot).toBeGreaterThan(0);
  expect(start).toBeGreaterThan(boot);
  expect(redaction).toBeGreaterThan(0);
  expect(redaction).toBeLessThan(start);
  expect(start).toBeLessThan(daemon.indexOf("await workersReady;"));
  expect(daemon.split("configureDaemonWorkers(")).toHaveLength(2);
});

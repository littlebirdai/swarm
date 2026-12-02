// The daemon wiring of the Claude backend switch (claudeSdk/switchBackend.ts):
// while a switch moves a session, nothing else may start it. The order is
// tested with the module; these guard that every way the daemon resumes a
// session asks the hold first.
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const read = (file: string) =>
  fs.readFileSync(path.join(import.meta.dir, file), "utf8");
const src = read("daemon.ts");
const block = (start: string, source = src) => {
  const i = source.indexOf(start);
  expect(i).toBeGreaterThan(-1);
  return source.slice(i, source.indexOf("\n}\n", i));
};

describe("backend switch hold in the daemon", () => {
  test("autoResumeSession refuses a held session before either backend's resume, except the switch's own", () => {
    const fn = block(
      "async function autoResumeSession(",
      read("auto-resume.ts"),
    );
    const hold = fn.indexOf("backendSwitchHeld(sessionId, conversationId)");
    expect(hold).toBeGreaterThan(-1);
    expect(fn.slice(hold - 60, hold)).toContain("!opts?.duringBackendSwitch");
    expect(hold).toBeLessThan(fn.search(/claudeSdkBackend\s*\.ensure\(/));
    expect(hold).toBeLessThan(fn.indexOf("resumeInFlight.get(sessionId)"));
  });

  test("the SDK backend's own resume asks the hold", () => {
    expect(src).toMatch(
      /mayResume: async \(convId, sessionId, userInitiated\) =>\s*!backendSwitchHeld\(convId, sessionId\) &&\s*resumeAllowed/,
    );
  });

  test("the switch holds both the conversation and the session, and resumes tmux past its own hold", () => {
    const fn = block("async function switchConversationBackend(");
    expect(fn).toContain("holdKeys: [conversationId, sessionId]");
    expect(fn).toContain("duringBackendSwitch: true");
    const stop = fn.slice(fn.indexOf("stop: async"), fn.indexOf("startSdk:"));
    expect(stop).not.toContain("clearConversationResumeState");
    expect(fn).toMatch(
      /requeue: \(\) =>\s*clearConversationResumeState\(\s*conversationId,\s*sessionId,?\s*\)/,
    );
  });

  test("repair stands down while a switch holds the conversation", () => {
    const repair = block(
      "async function repairAndResumeSession(",
      read("session-repair.ts"),
    );
    expect(
      repair.indexOf("backendSwitchHeld(sessionId, conversationId)"),
    ).toBeLessThan(repair.indexOf("repairInFlight.get(sessionId)"));
  });

  test("a kill cancels a switch in progress and waits for it to let go; a park is refused during one", () => {
    const lifecycle = fs.readFileSync(
      new URL("./daemon-commands/session-lifecycle.ts", import.meta.url),
      "utf8",
    );
    const kill = lifecycle.slice(
      lifecycle.indexOf('case "kill_session": {'),
      lifecycle.indexOf('case "hibernate_session": {'),
    );
    expect(kill).toContain(
      "await cancelBackendSwitch(conversationId, sessionIdHint)",
    );
    const park = lifecycle.slice(
      lifecycle.indexOf('case "hibernate_session": {'),
      lifecycle.indexOf("hibernateSessionNow(sessionId, conversationId)"),
    );
    expect(park).toContain(
      "if (backendSwitchHeld(sessionId, conversationId)) {",
    );
    expect(park).not.toContain("cancelBackendSwitch");
  });
});

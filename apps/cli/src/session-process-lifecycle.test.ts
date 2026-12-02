import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  SessionProcessFacade,
  SessionProcessHost,
} from "@codecast/session-process";
import {
  ensureSessionProcessOrExit,
  startSessionProcessLifecycle,
  type SessionProcessLifecycleDeps,
} from "./session-process-lifecycle.js";
import { strictStub } from "./test-helpers/strictStub.js";

const host = strictStub<SessionProcessHost>("host");

function harness(overrides: Partial<SessionProcessLifecycleDeps> = {}) {
  const logs: string[] = [];
  const errors: string[] = [];
  const lifecycle = startSessionProcessLifecycle({
    load: async () =>
      strictStub<SessionProcessFacade>("session-process", {
        dispose: async () => {},
      }),
    log: (message) => logs.push(message),
    logError: (message, error) => errors.push(`${message}: ${error.message}`),
    ...overrides,
  });
  return { lifecycle, logs, errors };
}

describe("session process lifecycle", () => {
  test("a failed start logs once and leaves service undefined", async () => {
    const { lifecycle, errors } = harness({
      load: async () => {
        throw new Error("boom");
      },
    });
    try {
      expect(await lifecycle.start(host)).toBeUndefined();
      expect(lifecycle.service).toBeUndefined();
      expect(errors).toEqual(["Session process service failed to start: boom"]);
    } finally {
      await lifecycle.stop();
    }
  });

  test("concurrent ensure calls share one load", async () => {
    let loads = 0;
    const facade = strictStub<SessionProcessFacade>("session-process", {
      dispose: async () => {},
    });
    const { lifecycle } = harness({
      load: async () => {
        loads++;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return facade;
      },
    });
    try {
      const [a, b] = await Promise.all([
        lifecycle.ensure(() => host),
        lifecycle.ensure(() => host),
      ]);
      expect(a).toBe(facade);
      expect(b).toBe(facade);
      expect(loads).toBe(1);
    } finally {
      await lifecycle.stop();
    }
  });

  test("stop while loading disposes the loaded service and refuses later starts", async () => {
    let disposed = 0;
    let markLoadStarted!: () => void;
    const loadStarted = new Promise<void>((resolve) => {
      markLoadStarted = resolve;
    });
    let releaseLoad!: (facade: SessionProcessFacade) => void;
    const facade = strictStub<SessionProcessFacade>("session-process", {
      dispose: async () => {
        disposed++;
      },
    });
    const { lifecycle } = harness({
      load: () =>
        new Promise((resolve) => {
          releaseLoad = resolve;
          markLoadStarted();
        }),
    });
    const starting = lifecycle.start(host);
    await loadStarted;
    const stopping = lifecycle.stop();
    releaseLoad(facade);
    expect(await starting).toBeUndefined();
    await stopping;
    expect(disposed).toBe(1);
    expect(lifecycle.service).toBeUndefined();
    expect(await lifecycle.start(host)).toBeUndefined();
  });

  test("failed dynamic load at boot logs and calls the daemon exit handler before watchers start", async () => {
    const { lifecycle, errors } = harness({
      load: async () => {
        throw new Error("dynamic import failed");
      },
    });
    let exited = 0;

    try {
      const booted = await ensureSessionProcessOrExit(
        lifecycle,
        () => host,
        () => {
          exited++;
        },
      );
      expect(booted).toBeUndefined();
      expect(exited).toBe(1);
      expect(errors).toEqual([
        "Session process service failed to start: dynamic import failed",
      ]);
      expect(lifecycle.service).toBeUndefined();
    } finally {
      await lifecycle.stop();
    }

    const daemonSource = readFileSync(
      join(import.meta.dir, "daemon.ts"),
      "utf8",
    );
    const mainAt = daemonSource.indexOf("async function main(");
    const bootCallAt = daemonSource.indexOf(
      "await ensureSessionProcessOrExit(",
      mainAt,
    );
    expect(bootCallAt).toBeGreaterThan(mainAt);
    expect(daemonSource).not.toContain("requireSessionProcess");
    expect(daemonSource).not.toContain("sessionProcessLifecycle.service?.");
    for (const beforeBoot of [
      "syncService.setDeliveryEchoes(",
      "hookServer = startHookServer(",
      "const transcriptUplink = startTranscriptUplink(syncService",
    ]) {
      const at = daemonSource.indexOf(beforeBoot, mainAt);
      expect(at).toBeGreaterThan(mainAt);
      expect(at).toBeLessThan(bootCallAt);
    }
    for (const upload of [
      "repairProjectPaths(syncService",
      "backfillPlanModeFromJSONL(syncService",
      "retryQueue.start()",
    ]) {
      expect(daemonSource.indexOf(upload, mainAt)).toBeGreaterThan(bootCallAt);
    }
    expect(
      daemonSource.indexOf("const watchdogInterval = startWatchdog(", mainAt),
    ).toBeGreaterThan(bootCallAt);
    expect(
      daemonSource.indexOf("startWorktreePools()", mainAt),
    ).toBeGreaterThan(bootCallAt);
    expect(
      daemonSource.indexOf("pollDaemonCommands()", mainAt),
    ).toBeGreaterThan(bootCallAt);
    expect(daemonSource).toContain("if (!syncServiceRef) return;");

    const indexSource = readFileSync(
      join(import.meta.dir, "session-file-index.ts"),
      "utf8",
    );
    const refreshAt = indexSource.indexOf(
      "export function refreshSessionFileIndex()",
    );
    const refreshEnd = indexSource.indexOf(
      "export function primeSessionFileIndexAtBoot()",
      refreshAt,
    );
    expect(refreshAt).toBeGreaterThan(-1);
    expect(indexSource.slice(refreshAt, refreshEnd)).not.toContain(
      "ensureSessionProcess",
    );
  });
});

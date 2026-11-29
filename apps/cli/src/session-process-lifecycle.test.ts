import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  SessionProcessFacade,
  SessionProcessHost,
} from "@codecast/session-process";
import { staleSessionVerdictFromProbe } from "./daemon.js";
import {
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

  test("failed dynamic load leaves probe unverifiable and skips teardown paths", async () => {
    const { lifecycle } = harness({
      load: async () => {
        throw new Error("dynamic import failed");
      },
    });
    const probe = async () => {
      const service = await lifecycle.ensure(() => host);
      if (!service) throw new Error("Session process service unavailable");
      return service.findSessionProcess("sess-1", "claude");
    };
    const liveness = async () => {
      const service = await lifecycle.ensure(() => host);
      return service ? service.tmuxAgentLiveness("cc-sess-1", "sess-1") : null;
    };

    try {
      const verdict = await staleSessionVerdictFromProbe(
        { status: "idle", ageMs: 60 * 60 * 1000, predatesBoot: true },
        probe,
      );
      expect(verdict).toBe("unverifiable");
      expect(await liveness()).toBeNull();
    } finally {
      await lifecycle.stop();
    }

    const daemonSource = readFileSync(
      join(import.meta.dir, "daemon.ts"),
      "utf8",
    );
    expect(daemonSource).toContain("void ensureSessionProcess();");
    expect(daemonSource).toContain(
      "ensureSessionProcess()\n      .then((service) => service?.reconcileLiveness())",
    );
    expect(daemonSource).toContain("if (!syncServiceRef) return;");
    expect(daemonSource).toContain(
      "const alive = await tmuxAgentLiveness(tmuxSession);\n              if (alive === false) return;",
    );
  });
});

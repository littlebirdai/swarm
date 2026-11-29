import { describe, expect, test } from "bun:test";
import type {
  SessionProcessFacade,
  SessionProcessHost,
} from "@codecast/session-process";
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
});

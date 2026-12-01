import { afterAll, expect, mock, spyOn, test } from "bun:test";
import { createTestDom } from "../../test-helpers/testDom";
import { HYDRATION_CRITICAL_READ_KEYS } from "../clientSyncRegistry";
import type { CacheStorage } from "./storage";

const dom = createTestDom("https://codecast.test/inbox");
const { _refreshPersistenceAvailableForTests } = await import("./db");
_refreshPersistenceAvailableForTests();
const { cacheStorage } = await import("../idb-cache");
const { bootInboxPersistence } = await import("../inbox-hydration");
afterAll(() => {
  dom.close();
  _refreshPersistenceAvailableForTests();
});

test.each(["resolved", "rejected"] as const)(
  "an async paint read from the old account is ignored when it %s",
  async (outcome) => {
    const paint = Promise.withResolvers<{
      lastFocusedConversationId: string;
    }>();
    const readStarted = Promise.withResolvers<void>();
    const read = spyOn(cacheStorage, "loadPaintCache").mockImplementation(
      () => {
        readStarted.resolve();
        return paint.promise;
      },
    );
    const critical = spyOn(cacheStorage, "loadCache").mockResolvedValue(null);
    const hydrating = spyOn(cacheStorage, "setHydrating").mockImplementation(
      () => {},
    );
    const setState = mock(() => {});
    let accountEpoch = 1;
    const state = {
      lastFocusedConversationId: null,
      _setIDBWrite() {},
      _setOutbox() {},
    };
    try {
      bootInboxPersistence(
        { getState: () => state, setState } as unknown as Parameters<
          typeof bootInboxPersistence
        >[0],
        () => accountEpoch,
        () => "feed",
        async () => false,
      );
      await readStarted.promise;
      accountEpoch++;
      if (outcome === "resolved")
        paint.resolve({ lastFocusedConversationId: "old-focus" });
      else paint.reject(new Error("The old account disconnected"));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(setState).not.toHaveBeenCalled();
      expect(critical).not.toHaveBeenCalled();
      expect(hydrating.mock.calls).toEqual([[true]]);
    } finally {
      read.mockRestore();
      critical.mockRestore();
      hydrating.mockRestore();
    }
  },
);

test("an active account hydrates its critical cache after the paint read fails", async () => {
  const finished = Promise.withResolvers<void>();
  const paint = spyOn(cacheStorage, "loadPaintCache").mockRejectedValue(
    new Error("Paint read failed"),
  );
  const critical = spyOn(cacheStorage, "loadCache")
    .mockResolvedValueOnce({ lastFocusedConversationId: "cached-focus" })
    .mockResolvedValue(null);
  const hydrating = spyOn(cacheStorage, "setHydrating").mockImplementation(
    (active) => {
      if (!active) finished.resolve();
    },
  );
  const state = {
    tabs: [],
    lastFocusedConversationId: null,
    currentSessionId: "open-session",
    _setIDBWrite() {},
    _setOutbox() {},
  };
  const setState = mock(() => {});
  try {
    bootInboxPersistence(
      { getState: () => state, setState } as unknown as Parameters<
        typeof bootInboxPersistence
      >[0],
      () => 1,
      () => "feed",
      async () => false,
    );
    await finished.promise;
    expect(critical).toHaveBeenCalledWith(HYDRATION_CRITICAL_READ_KEYS);
    expect(setState).toHaveBeenCalledWith({
      lastFocusedConversationId: "cached-focus",
    });
  } finally {
    paint.mockRestore();
    critical.mockRestore();
    hydrating.mockRestore();
  }
});

test("callbacks registered during boot use the current storage methods", async () => {
  const original = { ...cacheStorage };
  const paint = spyOn(cacheStorage, "loadPaintCache").mockResolvedValue(null);
  const hydrating = spyOn(cacheStorage, "setHydrating").mockImplementation(
    () => {},
  );
  const methods = {
    writePatches: mock<CacheStorage["writePatches"]>(() => {}),
    enqueueDispatch: mock<CacheStorage["enqueueDispatch"]>(() =>
      Promise.resolve(),
    ),
    removeDispatch: mock<CacheStorage["removeDispatch"]>(() => {}),
    loadOutbox: mock<CacheStorage["loadOutbox"]>(() => Promise.resolve([])),
  };
  const state = {
    _setIDBWrite: mock((_write: CacheStorage["writePatches"]) => {}),
    _setOutbox: mock(
      (
        _enqueue: CacheStorage["enqueueDispatch"],
        _remove: CacheStorage["removeDispatch"],
        _load: CacheStorage["loadOutbox"],
      ) => {},
    ),
  };
  const entry = { id: "queued-action" } as Parameters<
    CacheStorage["enqueueDispatch"]
  >[0];
  let epoch = 1;
  try {
    Object.assign(cacheStorage, {
      writePatches: () => {},
      enqueueDispatch: async () => {},
      removeDispatch: () => {},
      loadOutbox: async () => [],
    });
    bootInboxPersistence(
      { getState: () => state, setState() {} } as unknown as Parameters<
        typeof bootInboxPersistence
      >[0],
      () => epoch,
      () => "feed",
      async () => false,
    );
    epoch++;
    Object.assign(cacheStorage, methods);

    const [write] = state._setIDBWrite.mock.calls[0];
    const [enqueue, remove, load] = state._setOutbox.mock.calls[0];
    await write([], state);
    await enqueue(entry);
    await remove(entry.id);
    await load();

    expect(methods.writePatches).toHaveBeenCalledWith([], state);
    expect(methods.enqueueDispatch).toHaveBeenCalledWith(entry);
    expect(methods.removeDispatch).toHaveBeenCalledWith(entry.id);
    expect(methods.loadOutbox).toHaveBeenCalledTimes(1);
  } finally {
    paint.mockRestore();
    hydrating.mockRestore();
    Object.assign(cacheStorage, original);
  }
});

test("a critical cache rejection from the old account leaves the new account alone", async () => {
  const readStarted = Promise.withResolvers<void>();
  const read = Promise.withResolvers<null>();
  const paint = spyOn(cacheStorage, "loadPaintCache").mockResolvedValue(null);
  const critical = spyOn(cacheStorage, "loadCache").mockImplementation(() => {
    readStarted.resolve();
    return read.promise;
  });
  const hydrating = spyOn(cacheStorage, "setHydrating").mockImplementation(
    () => {},
  );
  const setState = mock(() => {});
  let accountEpoch = 1;
  const state = {
    _setIDBWrite() {},
    _setOutbox() {},
  };
  try {
    bootInboxPersistence(
      { getState: () => state, setState } as unknown as Parameters<
        typeof bootInboxPersistence
      >[0],
      () => accountEpoch,
      () => "feed",
      async () => false,
    );
    await readStarted.promise;
    accountEpoch++;
    read.reject(new Error("The old account disconnected during critical boot"));
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(critical).toHaveBeenCalledWith(HYDRATION_CRITICAL_READ_KEYS);
    expect(setState).not.toHaveBeenCalled();
    expect(hydrating.mock.calls).toEqual([[true]]);
  } finally {
    paint.mockRestore();
    critical.mockRestore();
    hydrating.mockRestore();
  }
});

test.each([
  ["pagehide", "pageshow"],
  ["freeze", "resume"],
])(
  "%s aborts critical boot before deferred reads and %s reboots it",
  async (hide, show) => {
    const { bindInboxBootLifecycle } = await import("../inbox-hydration");
    const firstRead = Promise.withResolvers<null>();
    const started = Promise.withResolvers<void>();
    const repainted = Promise.withResolvers<void>();
    const paint = spyOn(cacheStorage, "loadPaintCache").mockResolvedValue(null);
    const critical = spyOn(cacheStorage, "loadCache")
      .mockImplementationOnce(async () => {
        started.resolve();
        return firstRead.promise;
      })
      .mockResolvedValue(null);
    const hydrating = spyOn(cacheStorage, "setHydrating").mockImplementation(
      () => {},
    );
    let epoch = 1;
    const state = {
      clientStateInitialized: false,
      tabs: [],
      lastFocusedConversationId: null,
      currentSessionId: "current",
      _setIDBWrite() {},
      _setOutbox() {},
    };
    const store = {
      getState: () => state,
      setState(updates: Partial<typeof state>) {
        Object.assign(state, updates);
        if (state.clientStateInitialized) repainted.resolve();
      },
    } as unknown as Parameters<typeof bootInboxPersistence>[0];
    let resumed: ReturnType<typeof bootInboxPersistence>;
    const boot = () =>
      bootInboxPersistence(
        store,
        () => epoch,
        () => "feed",
        async () => false,
      );
    const stop = bindInboxBootLifecycle(
      store,
      () => ++epoch,
      () => epoch,
      () => {
        resumed = boot();
      },
    );
    try {
      const first = boot();
      await started.promise;
      const target = hide === "freeze" ? document : window;
      target.dispatchEvent(new window.Event(hide));
      firstRead.resolve(null);
      await first;
      expect(state.clientStateInitialized).toBe(false);
      expect(critical).toHaveBeenCalledTimes(1);
      target.dispatchEvent(new window.Event(show));
      await repainted.promise;
      await resumed;
      expect(critical).toHaveBeenCalledTimes(3);
    } finally {
      stop?.();
      hydrating.mockRestore();
      critical.mockRestore();
      paint.mockRestore();
    }
  },
);

test("critical apply ignores out-of-scope rows and inbox seeds even when returned by storage", async () => {
  const panel = await import("../desktop-panel-keys");
  const scope = spyOn(panel, "desktopWindowKeys").mockReturnValue([
    "settingsData",
  ]);
  const paint = spyOn(cacheStorage, "loadPaintCache").mockResolvedValue(null);
  const read = spyOn(cacheStorage, "loadCache")
    .mockResolvedValueOnce({
      currentUser: { _id: "unexpected-user" },
      liveInboxIdList: ["session"],
      teamInboxIdSnapshot: { team_id: "team-id", ids: ["team-session"] },
      settingsData: { panel: { _id: "panel" } },
    })
    .mockResolvedValue(null);
  const hydrating = spyOn(cacheStorage, "setHydrating").mockImplementation(
    () => {},
  );
  const state = {
    tabs: [],
    clientState: { ui: { inbox_scope: "team", active_team_id: "team-id" } },
    liveInboxIds: new Set(),
    teamInboxIds: new Set(),
    _setIDBWrite() {},
    _setOutbox() {},
  };
  const setState = mock((updates: object) => Object.assign(state, updates));
  try {
    await bootInboxPersistence(
      { getState: () => state, setState } as unknown as Parameters<
        typeof bootInboxPersistence
      >[0],
      () => 1,
      () => "feed",
      async () => false,
    );
    expect(read.mock.calls[0]?.[0]).toEqual(["settingsData"]);
    expect(
      setState.mock.calls.map(([updates]) => Object.keys(updates)),
    ).toEqual([["settingsData"], ["clientStateInitialized"]]);
  } finally {
    scope.mockRestore();
    paint.mockRestore();
    read.mockRestore();
    hydrating.mockRestore();
  }
});

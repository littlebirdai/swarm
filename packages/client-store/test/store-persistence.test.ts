import { afterEach, describe, expect, test } from "bun:test";
import {
  HEADLESS_STORE_PERSISTENCE,
  configureStorePersistence,
  getStorePersistence,
  lazyStorePersistence,
  type StorePersistenceAdapter,
} from "../src/store-persistence";

afterEach(() => configureStorePersistence(HEADLESS_STORE_PERSISTENCE));

describe("store persistence", () => {
  test("the store runs headless until a platform configures persistence", async () => {
    const persistence = getStorePersistence();
    expect(persistence).toBe(HEADLESS_STORE_PERSISTENCE);
    expect(persistence.available()).toBe(false);
    expect(await persistence.cacheStorage().loadCache()).toBeNull();
    expect(await persistence.loadOutboxStrict()).toEqual([]);
    expect(persistence.account().current()).toBeNull();
  });

  test("the configured adapter replaces the headless one", () => {
    const adapter: StorePersistenceAdapter = {
      ...HEADLESS_STORE_PERSISTENCE,
      available: () => true,
      schemaVersion: () => 7,
    };
    configureStorePersistence(adapter);
    expect(getStorePersistence().available()).toBe(true);
    expect(getStorePersistence().schemaVersion()).toBe(7);
  });

  test("a lazy adapter loads the platform adapter on its first call, once", () => {
    let loads = 0;
    const adapter = lazyStorePersistence(() => {
      loads++;
      return { ...HEADLESS_STORE_PERSISTENCE, schemaVersion: () => 3 };
    });
    expect(loads).toBe(0);
    expect(adapter.schemaVersion()).toBe(3);
    expect(adapter.available()).toBe(false);
    expect(loads).toBe(1);
  });
});

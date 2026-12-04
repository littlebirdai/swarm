import { Database } from "bun:sqlite";
import { configureStorePersistence } from "@codecast/client-store/store-persistence";
import { createSqliteCacheStorage } from "./sqlite-cache-storage";
import { mobileStorePersistence } from "./store-persistence-mobile";

export const TEST_PRINCIPAL = "userA";

export function installTestStorePersistence(principal = TEST_PRINCIPAL) {
  const cache = createSqliteCacheStorage(new Database(":memory:"), {
    principalSource: () => () => ({ principal, tokenState: "named" }),
    writeDelayMs: 0,
  });
  configureStorePersistence(mobileStorePersistence(cache));
  return cache;
}

installTestStorePersistence();

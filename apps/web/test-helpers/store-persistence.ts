import {
  configureStorePersistence,
  lazyStorePersistence,
} from "@swarm/client-store/store-persistence";

configureStorePersistence(
  lazyStorePersistence(
    () =>
      (
        require("../lib/store-persistence-web") as typeof import("../lib/store-persistence-web")
      ).webStorePersistence,
  ),
);

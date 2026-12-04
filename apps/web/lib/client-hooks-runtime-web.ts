import {
  configureClientHooksRuntime,
  DEFAULT_CLIENT_RUNTIME,
  type ClientRuntime,
} from "@codecast/client-hooks/runtime";
import { getPlatform } from "./analytics";
import { removeVerifiedArchivedBody } from "./archive-detail-fallback";
import { useWebDeferredCache } from "./deferred-cache-web";
import { whenInputQuiet } from "./inputQuiet";
import { openConnectUrl } from "./open-connect-url";
import { useWebSyncReplication } from "./sync-role-web";
import { windowDrawsTranscripts } from "./windowRole";

export const webClientRuntime: ClientRuntime = {
  ...DEFAULT_CLIENT_RUNTIME,
  whenInputQuiet,
  analyticsPlatform: getPlatform,
  windowDrawsTranscripts,
  useSyncReplication: useWebSyncReplication,
  useDeferredCache: useWebDeferredCache,
  removeVerifiedArchivedBody,
  confirmPresence: async (client, action, target) =>
    (await import("./passkeyPresence")).confirmPresence(client, action, target),
  openConnectUrl,
};

configureClientHooksRuntime(webClientRuntime);

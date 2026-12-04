import {
  configureClientHooksRuntime,
  DEFAULT_CLIENT_RUNTIME,
  type ClientRuntime,
} from "@codecast/client-hooks/runtime";

export const mobileClientRuntime: ClientRuntime = {
  ...DEFAULT_CLIENT_RUNTIME,
  analyticsPlatform: () => "mobile",
  windowDrawsTranscripts: () => true,
  useSyncReplication: () => {},
  useDeferredCache: () => true,
  removeVerifiedArchivedBody: async () => {},
};

configureClientHooksRuntime(mobileClientRuntime);

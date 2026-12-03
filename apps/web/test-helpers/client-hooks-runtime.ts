import { configureClientHooksRuntime } from "@codecast/client-hooks/runtime";

const web = () =>
  (
    require("../lib/client-hooks-runtime-web") as typeof import("../lib/client-hooks-runtime-web")
  ).webClientRuntime;

configureClientHooksRuntime({
  whenInputQuiet: (run, maxDeferMs) => web().whenInputQuiet(run, maxDeferMs),
  analyticsPlatform: () => web().analyticsPlatform(),
  windowDrawsTranscripts: () => web().windowDrawsTranscripts(),
  useSyncReplication: (eligible) => web().useSyncReplication(eligible),
  useDeferredCache: (key, wanted) => web().useDeferredCache(key, wanted),
  removeVerifiedArchivedBody: (...args) =>
    web().removeVerifiedArchivedBody(...args),
});

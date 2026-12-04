import {
  configureClientHooksRuntime,
  DEFAULT_CLIENT_RUNTIME,
  type ClientRuntime,
} from "@codecast/client-hooks/runtime";
import { Linking } from "react-native";

export const mobileClientRuntime: ClientRuntime = {
  ...DEFAULT_CLIENT_RUNTIME,
  analyticsPlatform: () => "mobile",
  windowDrawsTranscripts: () => true,
  useSyncReplication: () => {},
  useDeferredCache: () => true,
  removeVerifiedArchivedBody: async () => {},
  openConnectUrl: (url) => {
    void Linking.openURL(url).catch(() => {});
  },
};

configureClientHooksRuntime(mobileClientRuntime);

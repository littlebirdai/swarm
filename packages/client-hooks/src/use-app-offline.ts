import { useCallback, useState, useSyncExternalStore } from "react";
import { WEBSOCKET_HANDSHAKE_TIMEOUT_MS } from "@codecast/network";
import type { AppOffline } from "@codecast/network/connection-copy";

import { useClientRuntime } from "./runtime";
import { useWatchEffect } from "./use-watch-effect";
import { useWsConnected } from "./use-ws-connected";

export const DISCONNECT_GRACE_MS = WEBSOCKET_HANDSHAKE_TIMEOUT_MS + 5_000;
const CONVEX_SERVER_INACTIVITY_MS = 60_000;
export const STALE_OS_OFFLINE_MS = CONVEX_SERVER_INACTIVITY_MS + 15_000;

export {
  connectionChipCopy,
  connectionNotice,
  type AppOffline,
  type ConnectionChipCopy,
  type ConnectionNotice,
} from "@codecast/network/connection-copy";

export function useAppOffline(): AppOffline {
  const wsConnected = useWsConnected();
  const wsDown = !wsConnected;
  const { reachability } = useClientRuntime();

  const osOnline = useSyncExternalStore(
    useCallback(
      (onChange: () => void) => reachability.subscribe(onChange),
      [reachability],
    ),
    () => reachability.isOnline(),
    () => true,
  );
  const [osFlagStale, setOsFlagStale] = useState(false);
  const [downLong, setDownLong] = useState(false);

  useWatchEffect(() => {
    if (osOnline) {
      setOsFlagStale(false);
      return;
    }
    if (wsDown) return;
    const t = setTimeout(() => {
      console.warn(
        `[useAppOffline] the device has said offline for ${STALE_OS_OFFLINE_MS}ms while the Convex socket stayed up; treating the device flag as stale`,
      );
      setOsFlagStale(true);
    }, STALE_OS_OFFLINE_MS);
    return () => clearTimeout(t);
  }, [osOnline, wsDown]);

  const online = osOnline || osFlagStale;
  const down = wsDown || !online;
  useWatchEffect(() => {
    if (!down) {
      setDownLong(false);
      return;
    }
    const t = setTimeout(() => setDownLong(true), DISCONNECT_GRACE_MS);
    return () => clearTimeout(t);
  }, [down]);

  return { offline: down && downLong, online };
}

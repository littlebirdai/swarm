import { useCallback, useSyncExternalStore } from "react";
import { useConvex } from "convex/react";

export function useWsConnected(): boolean {
  const convex = useConvex();
  return useSyncExternalStore(
    useCallback(
      (onChange: () => void) => convex.subscribeToConnectionState(onChange),
      [convex],
    ),
    () => convex.connectionState().isWebSocketConnected,
    () => true,
  );
}

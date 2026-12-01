import {
  connectionEpoch,
  type ConnectionEvent,
  type ConnectionState,
} from "./connection-machine";
import type { CacheAuth } from "./epoch-ownership";
import { epochId } from "./protocol";
import type { CacheControlMessage } from "./rotation";

export function handleCacheControl(
  data: unknown,
  deps: {
    clientId: string;
    current(): ConnectionState;
    auth: CacheAuth;
    dispatch(event: ConnectionEvent): void;
    discover(epochId: string): void;
    post(message: CacheControlMessage): void;
  },
) {
  if (!data || typeof data !== "object") return;
  const message = data as CacheControlMessage;
  if (typeof message.from !== "string" || message.from === deps.clientId)
    return;
  const state = deps.current();
  const epoch = connectionEpoch(state);
  switch (message.type) {
    case "cacheCleared":
      if (
        typeof message.accountEpoch === "number" &&
        deps.auth.read().principal === message.principal
      )
        deps.dispatch({
          type: "cacheCleared",
          accountEpoch: message.accountEpoch,
        });
      break;
    case "ownerReady":
      if (
        state.kind === "workerOpening" &&
        epochId(state.epoch) === message.epochId
      )
        deps.discover(message.epochId);
      deps.dispatch({ type: "ownerReady" });
      break;
    case "opfsQuota":
      deps.dispatch({
        type: "opfsQuota",
        epochId: message.epochId,
        posted: true,
      });
      break;
    case "quiesce":
      if (!epoch || message.epochId !== epochId(epoch)) return;
      deps.dispatch({ type: "quiesce", epoch });
      if (deps.current().kind === "quiesced")
        deps.post({
          type: "quiesced",
          epochId: message.epochId,
          from: deps.clientId,
        });
      break;
  }
}

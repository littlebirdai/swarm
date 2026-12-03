import { expect, test } from "bun:test";
import { clearProtectedInboxMemory, useInboxStore } from "../inboxStore";
import {
  useRelayTokenDeltasStore,
  type RelayTokenDeltaSignal,
} from "../relay-token-deltas-store";
import { declareViewNav } from "../viewNav";

test("clearing protected memory drops the previous account's streamed replies", () => {
  const priorState = useInboxStore.getState();
  const signal = {
    type: "token_delta",
    run: 1,
    turn: "turn-1",
    message_id: "message-1",
    delta_seq: 1,
    text: "Private draft",
  } as RelayTokenDeltaSignal;
  try {
    useRelayTokenDeltasStore
      .getState()
      .applyRelayTokenDeltaSignal("conversation-1", signal);
    expect(
      useRelayTokenDeltasStore.getState().streams["conversation-1"],
    ).toBeDefined();
    clearProtectedInboxMemory();
    expect(useRelayTokenDeltasStore.getState().streams).toEqual({});
  } finally {
    useRelayTokenDeltasStore.setState({ streams: {} });
    declareViewNav("undo");
    useInboxStore.setState(priorState, true);
  }
});

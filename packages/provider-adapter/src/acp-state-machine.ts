export type AcpSessionPhase =
  | "opening"
  | "idle"
  | "prompt_sending"
  | "turn_active"
  | "cancelling"
  | "closing"
  | "closed";

export type AcpReceiptPhase =
  | "untracked"
  | "reserved"
  | "confirmed"
  | "rejected"
  | "in_doubt";

export interface AcpSessionState<Turn, Prompt> {
  readonly phase: AcpSessionPhase;
  readonly turn: Turn | undefined;
  readonly receipt: AcpReceiptPhase;
  readonly prompts: ReadonlyMap<string, Prompt>;
}

export type AcpSessionEvent<Turn, Prompt> =
  | { type: "steer_requested"; turn: Turn; tracked: boolean }
  | { type: "turn_confirmed"; persisted: boolean }
  | { type: "turn_finished"; rejected: boolean }
  | { type: "prompt_opened"; id: string; prompt: Prompt }
  | { type: "prompt_answered" | "prompt_cancelled"; id: string }
  | {
      type:
        | "opened"
        | "open_failed"
        | "prompt_sent"
        | "prompt_send_failed"
        | "cancel_requested"
        | "cancel_finished"
        | "close_requested"
        | "process_exited";
    };

type EventType = AcpSessionEvent<unknown, unknown>["type"];
type Transition =
  | "ignore"
  | "open"
  | "begin"
  | "sent"
  | "send_uncertain"
  | "confirm"
  | "finish"
  | "cancel"
  | "close"
  | "exit"
  | "add_prompt"
  | "remove_prompt";

const sessionTransitions = {
  opening: {
    opened: "open",
    open_failed: "close",
    steer_requested: "ignore",
    prompt_sent: "ignore",
    prompt_send_failed: "ignore",
    turn_confirmed: "ignore",
    turn_finished: "ignore",
    cancel_requested: "ignore",
    cancel_finished: "ignore",
    close_requested: "close",
    process_exited: "exit",
    prompt_opened: "ignore",
    prompt_answered: "ignore",
    prompt_cancelled: "ignore",
  },
  idle: {
    opened: "ignore",
    open_failed: "ignore",
    steer_requested: "begin",
    prompt_sent: "ignore",
    prompt_send_failed: "ignore",
    turn_confirmed: "ignore",
    turn_finished: "ignore",
    cancel_requested: "ignore",
    cancel_finished: "ignore",
    close_requested: "close",
    process_exited: "exit",
    prompt_opened: "add_prompt",
    prompt_answered: "remove_prompt",
    prompt_cancelled: "remove_prompt",
  },
  prompt_sending: {
    opened: "ignore",
    open_failed: "ignore",
    steer_requested: "ignore",
    prompt_sent: "sent",
    prompt_send_failed: "send_uncertain",
    turn_confirmed: "confirm",
    turn_finished: "finish",
    cancel_requested: "cancel",
    cancel_finished: "ignore",
    close_requested: "close",
    process_exited: "exit",
    prompt_opened: "add_prompt",
    prompt_answered: "remove_prompt",
    prompt_cancelled: "remove_prompt",
  },
  turn_active: {
    opened: "ignore",
    open_failed: "ignore",
    steer_requested: "ignore",
    prompt_sent: "ignore",
    prompt_send_failed: "ignore",
    turn_confirmed: "confirm",
    turn_finished: "finish",
    cancel_requested: "cancel",
    cancel_finished: "ignore",
    close_requested: "close",
    process_exited: "exit",
    prompt_opened: "add_prompt",
    prompt_answered: "remove_prompt",
    prompt_cancelled: "remove_prompt",
  },
  cancelling: {
    opened: "ignore",
    open_failed: "ignore",
    steer_requested: "ignore",
    prompt_sent: "ignore",
    prompt_send_failed: "ignore",
    turn_confirmed: "ignore",
    turn_finished: "ignore",
    cancel_requested: "ignore",
    cancel_finished: "finish",
    close_requested: "close",
    process_exited: "exit",
    prompt_opened: "ignore",
    prompt_answered: "ignore",
    prompt_cancelled: "ignore",
  },
  closing: {
    opened: "ignore",
    open_failed: "ignore",
    steer_requested: "ignore",
    prompt_sent: "ignore",
    prompt_send_failed: "ignore",
    turn_confirmed: "ignore",
    turn_finished: "ignore",
    cancel_requested: "ignore",
    cancel_finished: "ignore",
    close_requested: "ignore",
    process_exited: "exit",
    prompt_opened: "ignore",
    prompt_answered: "ignore",
    prompt_cancelled: "ignore",
  },
  closed: {
    opened: "ignore",
    open_failed: "ignore",
    steer_requested: "ignore",
    prompt_sent: "ignore",
    prompt_send_failed: "ignore",
    turn_confirmed: "ignore",
    turn_finished: "ignore",
    cancel_requested: "ignore",
    cancel_finished: "ignore",
    close_requested: "ignore",
    process_exited: "ignore",
    prompt_opened: "ignore",
    prompt_answered: "ignore",
    prompt_cancelled: "ignore",
  },
} satisfies Record<AcpSessionPhase, Record<EventType, Transition>>;

type ReceiptEvent = "persisted" | "rpc_rejected" | "ambiguous";

const receiptTransitions = {
  untracked: {
    persisted: "untracked",
    rpc_rejected: "untracked",
    ambiguous: "untracked",
  },
  reserved: {
    persisted: "confirmed",
    rpc_rejected: "rejected",
    ambiguous: "in_doubt",
  },
  confirmed: {
    persisted: "confirmed",
    rpc_rejected: "confirmed",
    ambiguous: "confirmed",
  },
  rejected: {
    persisted: "rejected",
    rpc_rejected: "rejected",
    ambiguous: "rejected",
  },
  in_doubt: {
    persisted: "in_doubt",
    rpc_rejected: "in_doubt",
    ambiguous: "in_doubt",
  },
} satisfies Record<AcpReceiptPhase, Record<ReceiptEvent, AcpReceiptPhase>>;

export function transitionAcpSession<Turn, Prompt>(
  state: AcpSessionState<Turn, Prompt>,
  event: AcpSessionEvent<Turn, Prompt>,
): AcpSessionState<Turn, Prompt> {
  const transition: Transition = sessionTransitions[state.phase][event.type];
  const receipt = receiptTransitions[state.receipt];
  switch (transition) {
    case "ignore":
      return state;
    case "open":
      return { ...state, phase: "idle" };
    case "begin":
      if (event.type !== "steer_requested") return state;
      return {
        ...state,
        phase: "prompt_sending",
        turn: event.turn,
        receipt: event.tracked ? "reserved" : "untracked",
      };
    case "sent":
      return { ...state, phase: "turn_active" };
    case "send_uncertain":
      return { ...state, phase: "turn_active", receipt: receipt.ambiguous };
    case "confirm":
      if (event.type !== "turn_confirmed") return state;
      return {
        ...state,
        phase: "turn_active",
        receipt: event.persisted ? receipt.persisted : receipt.ambiguous,
      };
    case "finish":
      return {
        phase: "idle",
        turn: undefined,
        receipt:
          event.type === "turn_finished" && event.rejected
            ? receipt.rpc_rejected
            : receipt.ambiguous,
        prompts: new Map(),
      };
    case "cancel":
      return {
        ...state,
        phase: "cancelling",
        receipt: receipt.ambiguous,
        prompts: new Map(),
      };
    case "close":
    case "exit":
      return {
        phase: transition === "close" ? "closing" : "closed",
        turn: undefined,
        receipt: receipt.ambiguous,
        prompts: new Map(),
      };
    case "add_prompt":
      if (event.type !== "prompt_opened" || state.prompts.has(event.id))
        return state;
      return {
        ...state,
        prompts: new Map(state.prompts).set(event.id, event.prompt),
      };
    case "remove_prompt": {
      if (
        (event.type !== "prompt_answered" &&
          event.type !== "prompt_cancelled") ||
        !state.prompts.has(event.id)
      )
        return state;
      const prompts = new Map(state.prompts);
      prompts.delete(event.id);
      return { ...state, prompts };
    }
  }
}

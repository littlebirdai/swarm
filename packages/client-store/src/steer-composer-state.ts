import { asyncAction, sync } from "./mutative-middleware";
import type { InboxStoreState } from "./inbox-store";
import type { api } from "@codecast/convex/convex/_generated/api";
import type { FunctionReturnType } from "convex/server";

export type SteerClaimState = NonNullable<
  FunctionReturnType<typeof api.collab.steerClaimState>
>;
export type SteerTurn = NonNullable<SteerClaimState["turn"]>;

export type TurnExpectation = {
  kind: "turn";
  turn: string | null;
  address?: SteerTurn;
  batonToken?: number | null;
};

export type SendState =
  | { kind: "submitting" | "saved" | "waiting-for-machine" | "with-agent" }
  | { kind: "waiting-for-driver"; driver: string }
  | { kind: "in-doubt" | "stale" | "refused" | "unsaved" | "suggested" };

export type ComposerPayload = {
  text: string;
  imageIds?: string[];
  quoteIds?: string[];
  typedWords?: string;
  clientId?: string;
};

export type ComposerControlCommand =
  | ({ kind: "send"; expected: TurnExpectation } & ComposerPayload)
  | ({ kind: "queue" | "suggest" } & ComposerPayload)
  | { kind: "ask" | "cancel-takeover" }
  | { kind: "takeover"; driverId: string; expected: TurnExpectation }
  | { kind: "interrupt"; expected: TurnExpectation };

export type SteerComposerCommand =
  | { kind: "cancel"; fenceId: string }
  | {
      kind: "takeover";
      expected: SteerTurn;
      holder: string;
      token: number | null;
    }
  | {
      kind: "send";
      clientId: string;
      text: string;
      imageIds?: string[];
      quoteIds?: string[];
      typedWords?: string;
      observed?: SteerTurn;
    };
type SteeringControl = Exclude<SteerComposerCommand, { kind: "send" }>;
type SteeringSend = Extract<SteerComposerCommand, { kind: "send" }>;
export type SteerComposerResult = { status: string; code?: string };

type GrantedRung = "view" | "suggest" | "drive" | "type";
export type ParticipantCommand =
  | { kind: "request"; conversationId: string; rung: GrantedRung }
  | {
      kind: "grant";
      conversationId: string;
      participantId: string;
      userId: string;
      rung: GrantedRung;
      requestedAt: number | null;
    }
  | {
      kind: "lower";
      conversationId: string;
      participantId: string;
      userId: string;
      rung: GrantedRung;
    }
  | {
      kind: "refuse";
      conversationId: string;
      participantId: string;
      userId: string;
      requestedAt: number;
    };
export type ParticipantAccess = FunctionReturnType<
  typeof api.participants.mine
> & {
  _id: string;
};
export type ParticipantRequest = FunctionReturnType<
  typeof api.participants.requests
>[number] & {
  _id: string;
  conversation_id: string;
};

export type ComposerControlCommandKey =
  | Exclude<ComposerControlCommand, ComposerPayload>["kind"]
  | "submit";
export type ComposerObservation = { key: string };
export type ComposerRetry = {
  id: string;
  payload: ComposerPayload;
  command?: Extract<
    ComposerControlCommand,
    { kind: "send" | "queue" | "suggest" }
  >;
};
export type ComposerOutcome = {
  observation: ComposerObservation;
  completed: ReadonlySet<ComposerControlCommandKey>;
  send?: { receipt: ComposerObservation; state: SendState };
  controlError?: "refused" | "in-doubt";
};
export type ComposerOperation = {
  observation?: ComposerObservation;
  receipt?: ComposerObservation;
  pending: ReadonlyMap<ComposerControlCommandKey, ComposerObservation>;
  outcome?: ComposerOutcome;
  retries: ComposerRetry[];
};

type State = {
  fencedSteerClaims: Record<string, SteerClaimState>;
  participantAccess: Record<string, ParticipantAccess>;
  participantRequests: Record<string, ParticipantRequest>;
  composerOperations: Record<string, ComposerOperation>;
};
type Draft = State & Pick<InboxStoreState, "pending">;
type SteerComposerSlice = State & {
  updateComposerOperation: (id: string, value: ComposerOperation) => void;
  changeParticipant: (command: ParticipantCommand) => Promise<unknown>;
  controlSteerComposer: (
    convId: string,
    command: SteeringControl,
  ) => Promise<SteerComposerResult>;
  sendSteerComposer: (
    convId: string,
    command: SteeringSend,
  ) => Promise<SteerComposerResult>;
  retireSteerControl: (id: string) => void;
  settleCollabCommand: (
    action: string,
    args: unknown[],
    result: unknown,
    locks: ReadonlySet<string>,
  ) => void;
};
type Store = {
  _dispatch: (action: string, args: unknown[]) => Promise<SteerComposerResult>;
};

export function canStopSteerCommand(row: SteerClaimState, expected: SteerTurn) {
  return (
    row.turn?.id === expected.id &&
    row.turn.run === expected.run &&
    row.turn.start_event_seq === expected.start_event_seq
  );
}

export function createSteerComposerSlice(get: () => Store): SteerComposerSlice {
  return {
    fencedSteerClaims: {},
    participantAccess: {},
    participantRequests: {},
    composerOperations: {},
    updateComposerOperation: sync(function (
      this: State,
      id: string,
      value: ComposerOperation,
    ) {
      this.composerOperations[id] = value;
    }),
    changeParticipant: asyncAction(function (
      this: Draft,
      command: ParticipantCommand,
    ) {
      if (command.kind === "request") {
        const id = command.conversationId;
        const prior = this.participantAccess[id];
        if (prior) prior.requested_rung = command.rung;
      } else {
        const row = this.participantRequests[command.participantId];
        if (!row) return;
        row.requested_rung = null;
        if (command.kind !== "refuse") row.rung = command.rung;
      }
    }),
    controlSteerComposer: asyncAction(function (
      this: Draft,
      id: string,
      command: SteeringControl,
    ) {
      const row = this.fencedSteerClaims[id];
      if (!row) return;
      switch (command.kind) {
        case "takeover":
          row.takeover_pending = true;
          return;
        case "cancel":
          row.takeover_pending = false;
          row.fence_id = null;
          return;
      }
    }),
    sendSteerComposer: (id: string, command: SteeringSend) =>
      get()._dispatch("controlSteerComposer", [id, command]),
    retireSteerControl: sync(function (this: Draft, id: string) {
      for (const field of ["takeover_pending", "fence_id"])
        delete this.pending[`fencedSteerClaims:${id}:${field}`];
    }),
    settleCollabCommand: sync(function (
      this: Draft,
      action: string,
      args: unknown[],
      result: unknown,
      locks: ReadonlySet<string>,
    ) {
      if (!result || typeof result !== "object") return;
      const retire = (key: string) => {
        const entry = this.pending[key];
        if (!entry?.lock || !locks.has(entry.lock)) return false;
        delete this.pending[key];
        return true;
      };
      if (
        action === "controlSteerComposer" &&
        "status" in result &&
        result.status === "granted"
      ) {
        const [id] = args as [string];
        const row = this.fencedSteerClaims[id];
        if (retire(`fencedSteerClaims:${id}:takeover_pending`) && row)
          row.takeover_pending = false;
      }
    }),
  } as unknown as SteerComposerSlice;
}

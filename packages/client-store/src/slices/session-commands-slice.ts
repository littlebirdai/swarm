import type { InboxStoreState } from "../inbox-store";
import { asyncAction, sync } from "../mutative-middleware";
import { stampSessionCommand } from "../session-command-stamp";
import type { RewindFilesOp } from "@codecast/daemon/rewindFiles";
import { stageSessionReconfigure } from "../session-reconfigure";
import { draftQueuedRow } from "./message-send-slice";
import { cloudAgentProviderOfConversation } from "@codecast/agent-clients/cloudAgents";
import { isInterruptControlMessage } from "../inbox-overlays";
import { lastTimelineMessage, appendOptimisticMessage } from "./messages-slice";

export type SessionCommandsDraft = Pick<
  InboxStoreState,
  | "conversations"
  | "currentUser"
  | "fencedObservedTurns"
  | "guestSuggestions"
  | "messages"
  | "newSessionHolds"
  | "pendingMessages"
  | "questionResolutions"
  | "sessionCommands"
  | "sessions"
  | "workflowRuns"
>;

export type SessionCommandsSliceState = {};

export type SessionCommandsSliceActions = {
  hibernateSession: (
    requestId: string,
    convId: string,
    sessionId: string,
    ownerDeviceId: string,
  ) => Promise<any>;
  switchClaudeBackend: (
    requestId: string,
    convId: string,
    backend: "sdk" | "tmux",
    interrupt?: boolean,
  ) => Promise<any>;
  restartSession: (
    requestId: string,
    convId: string,
    ghost?: Record<string, unknown>,
    repair?: boolean,
  ) => Promise<any>;
  rewindFiles: (
    requestId: string,
    convId: string,
    op: RewindFilesOp,
    opts?: {
      message_ts?: number;
      fingerprint?: string;
      overwrite?: boolean;
      path?: string;
      staged_id?: string;
      discard_token?: string;
    },
  ) => Promise<any>;
  confirmSessionCommand: (requestId: string) => void;
  dismissSessionCommand: (requestId: string) => void;
  convCommand: (
    convId: string,
    command: string,
    extraArgs?: Record<string, any>,
    optimistic?: Record<string, any>,
  ) => Promise<any>;
};

export type SessionCommandsSlice = SessionCommandsSliceState &
  SessionCommandsSliceActions;

export function createSessionCommandsSlice(): SessionCommandsSlice {
  return {
    hibernateSession: asyncAction(function (
      this: SessionCommandsDraft,
      requestId: string,
      convId: string,
      _sessionId: string,
      _ownerDeviceId: string,
    ) {
      stampSessionCommand(this, {
        _id: requestId,
        conversation_id: convId,
        command: "hibernate_session",
      });
    }) as unknown as SessionCommandsSliceActions["hibernateSession"],
    switchClaudeBackend: asyncAction(function (
      this: SessionCommandsDraft,
      requestId: string,
      convId: string,
      backend: "sdk" | "tmux",
      _interrupt?: boolean,
    ) {
      stampSessionCommand(this, {
        _id: requestId,
        conversation_id: convId,
        command: "switch_claude_backend",
        kind: "backend",
        backend,
      });
    }) as unknown as SessionCommandsSliceActions["switchClaudeBackend"],
    restartSession: asyncAction(function (
      this: SessionCommandsDraft,
      requestId: string,
      convId: string,
      _ghost?: Record<string, unknown>,
      repair?: boolean,
    ) {
      const prev = Object.values(this.sessionCommands).find(
        (r: any) =>
          r.conversation_id === convId &&
          r.kind === "restart" &&
          !r.confirmed_at,
      );
      stampSessionCommand(this, {
        _id: requestId,
        conversation_id: convId,
        command: "resume_session",
        kind: repair ? "repair" : "restart",
        ...(repair && prev
          ? { started_at: prev.started_at ?? prev.requested_at }
          : {}),
      });
    }) as unknown as SessionCommandsSliceActions["restartSession"],
    rewindFiles: asyncAction(function (
      this: SessionCommandsDraft,
      requestId: string,
      convId: string,
      op: RewindFilesOp,
      opts?: {
        message_ts?: number;
      },
    ) {
      stampSessionCommand(this, {
        _id: requestId,
        conversation_id: convId,
        command: "rewind_files",
        kind: "rewind",
        op,
        ...(opts?.message_ts !== undefined
          ? { message_ts: opts.message_ts }
          : {}),
      });
    }) as unknown as SessionCommandsSliceActions["rewindFiles"],
    confirmSessionCommand: sync(function (
      this: SessionCommandsDraft,
      requestId: string,
    ) {
      const row = this.sessionCommands[requestId];
      if (row && !row.confirmed_at) row.confirmed_at = Date.now();
    }),
    dismissSessionCommand: sync(function (
      this: SessionCommandsDraft,
      requestId: string,
    ) {
      delete this.sessionCommands[requestId];
    }),
    convCommand: asyncAction(function (
      this: SessionCommandsDraft,
      convId: string,
      command: string,
      extraArgs?: Record<string, any>,
      optimistic?: Record<string, any>,
    ) {
      if (command === "reconfigureSession") {
        stageSessionReconfigure(this.sessions[convId], extraArgs);
        return optimistic?.rememberDeviceId;
      }
      if (
        command === "sendEscapeToSession" ||
        command === "stopAndSendToSession"
      ) {
        if (extraArgs?.request_id)
          stampSessionCommand(this, {
            _id: extraArgs.request_id,
            conversation_id: convId,
            command: "escape",
            kind: "interrupt",
          });
        if (command === "stopAndSendToSession")
          draftQueuedRow(
            this,
            convId,
            extraArgs!.content,
            extraArgs!.client_id,
          );
        const session = this.sessions[convId];
        const agentType =
          session?.agent_type ?? this.conversations[convId]?.agent_type;
        if (session) {
          session.agent_status = "idle";
          session.is_idle = true;
        }
        const row = session ?? this.conversations[convId];
        const cloudAgent =
          !!row &&
          !!cloudAgentProviderOfConversation(
            agentType,
            row.session_id,
            row.model,
          );
        if (
          row &&
          !cloudAgent &&
          !isInterruptControlMessage(lastTimelineMessage(this, convId)?.content)
        ) {
          appendOptimisticMessage(
            this,
            convId,
            agentType === "codex"
              ? "<turn_aborted>"
              : "[Request interrupted by user]",
          );
        }
      }
      if (optimistic && this.sessions[convId])
        Object.assign(this.sessions[convId], optimistic);
    }),
  };
}

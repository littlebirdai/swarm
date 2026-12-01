import type { SteerRequest } from "@codecast/provider-contract";
import type { SessionUpdate } from "./acp-schema";
import type { DurablePayload, Emit } from "./provider-events";
import type { providerEnvelope } from "./provider-session";
import type * as Effect from "effect/Effect";

export interface AcpTurn {
  readonly id: string;
  readonly rpcId: number;
  readonly request: SteerRequest;
  userText: string;
  userEmitted: boolean;
  assistantText: string;
  assistantIndex: number;
}

export const maxMessageLength = 1024 * 1024;

export function acpTurnOutput(
  emit: Emit,
  envelope: Effect.Success<ReturnType<typeof providerEnvelope>>,
  durable: (payload: DurablePayload, turnId: string | null) => void,
) {
  function flushUser(active: AcpTurn) {
    if (active.userEmitted || !active.userText) return;
    active.userEmitted = true;
    const { input, authors, delivery_id } = active.request;
    const expectedText = input
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("");
    durable(
      {
        kind: "message.user",
        body: {
          text: active.userText,
          authors: [...authors],
          ...(active.userText === expectedText ? { delivery_id } : {}),
        },
      },
      active.id,
    );
    active.userText = "";
  }

  function messageId(active: AcpTurn) {
    return `${active.id}:assistant:${active.assistantIndex}`;
  }

  function flushAssistant(active: AcpTurn) {
    if (!active.assistantText) return;
    durable(
      {
        kind: "message.assistant",
        body: { message_id: messageId(active), text: active.assistantText },
      },
      active.id,
    );
    active.assistantIndex++;
    active.assistantText = "";
  }

  function assistantChunk(active: AcpTurn, text: string) {
    flushUser(active);
    if (active.assistantText.length + text.length > maxMessageLength)
      flushAssistant(active);
    emit({
      ...envelope(),
      turn: active.id,
      kind: "message.delta",
      body: {
        message_id: messageId(active),
        text,
        offset: active.assistantText.length,
      },
    });
    active.assistantText += text;
  }

  function end(active: AcpTurn, reason: string) {
    flushUser(active);
    flushAssistant(active);
    durable({ kind: "turn.ended", body: { reason } }, active.id);
  }

  function update(
    update: typeof SessionUpdate.Type,
    active: AcpTurn | undefined,
  ) {
    const publish = (payload: DurablePayload) =>
      durable(payload, active?.id ?? null);
    switch (update.sessionUpdate) {
      case "available_commands_update":
        publish({
          kind: "context",
          body: {
            data: { availableCommands: [...update.availableCommands] },
          },
        });
        return;
      case "model_changed":
        publish({
          kind: "context",
          body: { data: { model: update.model_id } },
        });
        return;
      case "tool_call":
        if (active) {
          flushUser(active);
          flushAssistant(active);
        }
        publish({
          kind: "tool.call",
          body: {
            call_id: update.toolCallId,
            name: update.title,
            input: update.rawInput ?? null,
          },
        });
        return;
      case "tool_call_update":
        if (update.status === "completed" || update.status === "failed")
          publish({
            kind: "tool.result",
            body: {
              call_id: update.toolCallId,
              output: {
                inline:
                  update.rawOutput === undefined
                    ? [...(update.content ?? [])]
                    : update.rawOutput,
              },
              is_error: update.status === "failed",
            },
          });
        return;
      case "user_message_chunk":
        if (
          !active ||
          active.userEmitted ||
          active.userText.length + update.content.text.length > maxMessageLength
        )
          return;
        active.userText += update.content.text;
        return;
      case "agent_message_chunk":
        if (!active) return;
        assistantChunk(active, update.content.text);
        return;
      case "turn_completed":
        if (
          active &&
          active.assistantIndex === 0 &&
          !active.assistantText &&
          update.agent_result
        )
          assistantChunk(active, update.agent_result);
        return;
    }
  }

  return { end, update };
}

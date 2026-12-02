import type { ClaimGrant } from "@codecast/edge-client";
import type { CanonicalEvent, EdgeJson } from "@codecast/edge-contract";
import type { AppServerPromptDetails } from "@codecast/provider-adapter";
import { makeFunctionReference } from "convex/server";
import type { OwnedSession } from "@codecast/provider-contract";
import { redactSecrets } from "../redact.js";
import type { SyncService } from "../syncService.js";
import { ownedLabel, type OwnedRuntimeProfile } from "./driver.js";

export function isPromptStateEvent(event: CanonicalEvent): boolean {
  if (
    event.kind === "prompt.opened" ||
    event.kind === "prompt.settled" ||
    event.kind === "turn.ended" ||
    event.kind === "session.ended"
  ) {
    return true;
  }
  return (
    event.kind === "context" &&
    event.body.data !== null &&
    typeof event.body.data === "object" &&
    !Array.isArray(event.body.data) &&
    "cancelled_prompt_id" in event.body.data
  );
}

type Question = {
  id: string;
  question: string;
  header?: string;
  isSecret: boolean;
  options: { label: string; description?: string }[];
};

export type ProviderPromptSource = "claude" | "codex" | "acp";

type PermissionCard = { kind: "permission"; turn: string; rowId: string };
type QuestionCard = {
  kind: "question";
  turn: string;
  messageUuid: string;
  toolCallId?: string;
  rowId?: string;
  published?: true;
  questions?: Question[];
};
type OpenCard = PermissionCard | QuestionCard;
type StoredCard = OpenCard & { id: string };
type StoredCardPage = {
  page: StoredCard[];
  continueCursor: string;
  isDone: boolean;
};
const listOwnedPromptCards = makeFunctionReference<
  "query",
  {
    conversation_id: string;
    api_token: string;
    paginationOpts: { cursor: string | null; numItems: number };
  },
  StoredCardPage
>("permissions:listOwnedPromptCards");

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}

function readQuestions(value: unknown): Question[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return;
  const questions: Question[] = [];
  const ids = new Set<string>();
  for (const valueQuestion of value) {
    const entry = object(valueQuestion);
    if (
      !entry ||
      typeof entry.id !== "string" ||
      !entry.id.trim() ||
      ids.has(entry.id) ||
      typeof entry.question !== "string" ||
      typeof entry.is_secret !== "boolean"
    )
      return;
    ids.add(entry.id);
    const options = Array.isArray(entry.options) ? entry.options : [];
    questions.push({
      id: entry.id,
      question: entry.question,
      ...(typeof entry.header === "string" && { header: entry.header }),
      isSecret: entry.is_secret,
      options: options.flatMap((valueOption: unknown) => {
        const option = object(valueOption);
        return typeof option?.label === "string"
          ? [
              {
                label: option.label,
                ...(typeof option.description === "string" && {
                  description: option.description,
                }),
              },
            ]
          : [];
      }),
    });
  }
  return questions;
}

function resolution(
  label: string,
  questions: readonly Question[],
  answer: EdgeJson,
): string {
  const answers = object(object(answer)?.answers);
  if (!answers) return `${label} question cancelled`;
  const chosen = questions.flatMap(({ id, question }) => {
    const values = Array.isArray(answers[id])
      ? answers[id]
      : object(answers[id])?.answers;
    if (
      !Array.isArray(values) ||
      !values.every((value) => typeof value === "string")
    )
      return [];
    return [{ question, value: values.join(", ") }];
  });
  if (!chosen.length) return `${label} question cancelled`;
  if (questions.length === 1)
    return `Answered from the app: ${chosen[0]!.value}`;
  return chosen
    .map(({ question, value }) => `"${question}"="${value}"`)
    .join(", ");
}

export class CodexPilotPromptCards {
  private readonly open = new Map<string, OpenCard>();
  private readonly providerPrompts = new Map<
    string,
    { agent: ProviderPromptSource; prompt: AppServerPromptDetails; cwd: string }
  >();

  retainProviderPrompt(
    agent: ProviderPromptSource,
    prompt: AppServerPromptDetails,
    cwd: string,
  ) {
    this.providerPrompts.set(prompt.promptId, { agent, prompt, cwd });
  }

  constructor(
    private readonly owner: () =>
      | Pick<OwnedRuntimeProfile, "agent" | "displaysMessages">
      | undefined,
  ) {}

  private label(): string {
    const owner = this.owner();
    return owner ? ownedLabel(owner.agent) : "Owned agent";
  }
  async recover(
    conversationId: string,
    bearer: string,
    syncService: SyncService,
    pendingPrompts: () => readonly { id: string; turn: string }[],
    signal: AbortSignal,
  ): Promise<void> {
    let cursor: string | null = null;
    for (;;) {
      signal.throwIfAborted();
      const page: StoredCardPage = await syncService
        .getClient()
        .query(listOwnedPromptCards, {
          conversation_id: conversationId,
          api_token: bearer,
          paginationOpts: { cursor, numItems: 64 },
        });
      const pending = new Map(
        pendingPrompts().map(({ id, turn }) => [id, turn]),
      );
      const at = Date.now();
      for (const { id, ...card } of page.page) {
        const published: OpenCard =
          card.kind === "question" ? { ...card, published: true } : card;
        if (pending.get(id) === card.turn) this.open.set(id, published);
        else
          await this.close(
            id,
            published,
            conversationId,
            at,
            syncService,
            null,
          );
      }
      if (page.isDone) return;
      cursor = page.continueCursor;
    }
  }

  async closeAll(
    conversationId: string,
    at: number,
    syncService: SyncService,
    turn?: string | null,
  ): Promise<void> {
    const results = await Promise.allSettled(
      [...this.open]
        .filter(([, card]) => turn === undefined || card.turn === turn)
        .map(([id, card]) =>
          this.close(id, card, conversationId, at, syncService, null),
        ),
    );
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  }

  async publish(
    event: CanonicalEvent,
    claim: ClaimGrant,
    session: OwnedSession,
    syncService: SyncService,
    onBlocked: () => void,
  ): Promise<void> {
    const owner = this.owner();
    if (!owner) return;
    const { session: conversationId, turn, at } = event;
    if (event.kind === "prompt.opened" && turn) {
      const { prompt_id, tool_call_id, kind } = event.body;
      if (this.open.has(prompt_id)) {
        if (kind === "permission") onBlocked();
        return;
      }
      const provider = this.providerPrompts.get(prompt_id);
      this.providerPrompts.delete(prompt_id);
      if (provider) {
        const { decideClaudePrompt, decideCodexPrompt } =
          await import("./approval-decision-client.js");
        const decide =
          provider.agent === "claude"
            ? decideClaudePrompt
            : provider.agent === "acp"
              ? (await import("./acp-prompt-approval.js")).decideAcpPrompt
              : decideCodexPrompt;
        const decision = await decide(
          syncService,
          provider.prompt,
          {
            conversationId,
            run: event.run,
            fencingToken: claim.fencing_token,
            turn,
          },
          { cwd: provider.cwd },
        );
        if ("answer" in decision) {
          await session.answer({
            expected: {
              run: claim.run,
              fencing_token: claim.fencing_token,
              prompt_id,
            },
            by: { kind: "agent", id: "system:approval_policy" },
            answer: decision.answer,
          });
          return;
        }
        if (kind === "permission") {
          this.open.set(prompt_id, { kind, turn, rowId: decision.cardId });
          onBlocked();
        } else {
          this.open.set(prompt_id, {
            kind: "question",
            turn,
            rowId: decision.cardId,
            toolCallId: tool_call_id,
            messageUuid: `owned-prompt:${event.run}:${turn}:${prompt_id}`,
          });
          onBlocked();
        }
        return;
      }
      await session.answer({
        expected: {
          run: claim.run,
          fencing_token: claim.fencing_token,
          prompt_id,
        },
        by: { kind: "agent", id: "system:approval_policy" },
        answer: { type: "deny" },
      });
      return;
    }

    if (event.kind === "context") {
      const data = object(event.body.data);
      if (typeof data?.prompt_id !== "string") return;
      const card = this.open.get(data.prompt_id);
      if (card?.kind !== "question" || card.turn !== turn || card.questions)
        return;
      const questions = readQuestions(data.questions);
      if (!questions || questions.some(({ isSecret }) => isSecret)) {
        await session.answer({
          expected: {
            run: claim.run,
            fencing_token: claim.fencing_token,
            prompt_id: data.prompt_id,
          },
          by: { kind: "agent", id: owner.agent },
          answer: { type: "cancel" },
        });
        return;
      }
      if (!card.published && owner.displaysMessages)
        await syncService.addMessages({
          conversationId,
          messages: [
            {
              messageUuid: card.messageUuid,
              role: "assistant",
              content: "",
              timestamp: at,
              toolCalls: [
                {
                  id: card.toolCallId ?? data.prompt_id,
                  name: "AskUserQuestion",
                  input: { questions, fencedTurnId: turn },
                },
              ],
            },
          ],
        });
      if (owner.displaysMessages) card.published = true;
      card.questions = questions;
      onBlocked();
      return;
    }

    if (event.kind === "prompt.settled") {
      const { prompt_id, answer } = event.body;
      const card = this.open.get(prompt_id);
      if (card)
        await this.close(
          prompt_id,
          card,
          conversationId,
          at,
          syncService,
          answer,
        );
    } else if (event.kind === "session.ended") {
      await this.closeAll(conversationId, at, syncService);
    } else if (event.kind === "turn.ended") {
      await this.closeAll(conversationId, at, syncService, turn);
    }
  }

  private async close(
    id: string,
    card: OpenCard,
    conversationId: string,
    at: number,
    syncService: SyncService,
    answer: EdgeJson,
  ): Promise<void> {
    if (card.rowId) await syncService.cancelPermissionRequest(card.rowId);
    if (
      card.kind === "question" &&
      card.published &&
      this.owner()?.displaysMessages
    ) {
      await syncService.addMessages({
        conversationId,
        messages: [
          {
            messageUuid: `${card.messageUuid}-closed`,
            role: "human",
            content: "",
            timestamp: at,
            toolResults: [
              {
                toolUseId: card.toolCallId ?? id,
                content: resolution(this.label(), card.questions ?? [], answer),
              },
            ],
          },
        ],
      });
    }
    if (this.open.get(id) === card) this.open.delete(id);
  }
}

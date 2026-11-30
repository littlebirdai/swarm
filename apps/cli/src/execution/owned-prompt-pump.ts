import {
  createHttpEdgeTransport,
  createPromptCommandPump,
  type ClaimGrant,
  type PromptAnswerDispatch,
  type PromptAnswerOutcome,
  type PromptCommandLatency,
  type PromptCommandPumpFacade,
  type PromptSessionSnapshot,
} from "@codecast/edge-client";
import type { ProviderOwnedSession } from "@codecast/provider-adapter";
import type { AnswerRequest } from "@codecast/provider-contract";
export { isPromptStateEvent } from "./codex-pilot-prompt-cards.js";

function toAnswerRequest(request: PromptAnswerDispatch): AnswerRequest {
  return {
    expected: {
      run: request.expected.run,
      fencing_token: request.expected.fencing_token,
      prompt_id: request.expected.prompt_id,
    },
    by: {
      kind: request.by.kind === "person" ? "person" : "agent",
      id: request.by.id,
    },
    answer: request.answer,
  };
}

export interface OwnedPromptPilotNode {
  readonly conversationId: string | undefined;
  readonly children: { values(): IterableIterator<OwnedPromptPilotNode> };
  promptListener?: () => void;
  promptState():
    | { readonly claim: ClaimGrant; readonly session: ProviderOwnedSession }
    | undefined;
  edgeOptions():
    | {
        readonly siteUrl: string;
        readonly bearer: string;
        readonly log: (message: string) => void;
      }
    | undefined;
}

function allNodes(root: OwnedPromptPilotNode): OwnedPromptPilotNode[] {
  return [root, ...root.children.values()];
}

function activeNodeFor(
  root: OwnedPromptPilotNode,
  conversationId: string,
  run?: number,
  strictRun = false,
):
  | { readonly claim: ClaimGrant; readonly session: ProviderOwnedSession }
  | undefined {
  let fallback:
    | { readonly claim: ClaimGrant; readonly session: ProviderOwnedSession }
    | undefined;
  for (const node of allNodes(root)) {
    if (node.conversationId !== conversationId) continue;
    const state = node.promptState();
    if (!state) continue;
    if (run === undefined || state.claim.run === run) return state;
    fallback ??= state;
  }
  return strictRun ? undefined : fallback;
}

function openPromptIdsOf(session: ProviderOwnedSession): string[] {
  return (session.getPendingPrompts?.() ?? []).map(({ id }) => id);
}

export function startOwnedPromptPump(options: {
  readonly pilot: OwnedPromptPilotNode;
  readonly machine: string;
  readonly boot: string;
  readonly fallbackPollMs?: number;
  readonly onLatency?: (entry: PromptCommandLatency) => void;
}): PromptCommandPumpFacade | undefined {
  const edge = options.pilot.edgeOptions();
  if (!edge) return undefined;
  const transport = createHttpEdgeTransport(
    new URL("/edge/v1/", edge.siteUrl),
    {
      Authorization: `Bearer ${edge.bearer}`,
    },
  );
  const hasOpenPrompts = () =>
    allNodes(options.pilot).some((node) => {
      const state = node.promptState();
      return state ? openPromptIdsOf(state.session).length > 0 : false;
    });
  const pump = createPromptCommandPump({
    transport,
    machine: options.machine,
    boot: options.boot,
    fallbackPollMs: options.fallbackPollMs,
    onLatency: options.onLatency,
    log: edge.log,
    target: {
      inspect: (sessionId, run): PromptSessionSnapshot | undefined => {
        const active = activeNodeFor(options.pilot, sessionId, run);
        if (!active) return undefined;
        return {
          run: active.claim.run,
          fencing_token: active.claim.fencing_token,
          openPromptIds: openPromptIdsOf(active.session),
        };
      },
      answer: async (
        sessionId,
        request: PromptAnswerDispatch,
        signal: AbortSignal,
      ): Promise<PromptAnswerOutcome> => {
        const active = activeNodeFor(
          options.pilot,
          sessionId,
          request.expected.run,
          true,
        );
        if (!active) return { status: "closed" };
        return active.session.answer(toAnswerRequest(request), signal);
      },
      hasOpenPrompts,
    },
  });
  options.pilot.promptListener = () => {
    pump.notifyPromptState(hasOpenPrompts());
  };
  if (hasOpenPrompts()) pump.notifyPromptState(true);
  return {
    drainOnce: (signal) => pump.drainOnce(signal),
    wake: () => pump.wake(),
    notifyPromptState: (hasOpen) => pump.notifyPromptState(hasOpen),
    close: async () => {
      options.pilot.promptListener = undefined;
      await pump.close();
    },
  };
}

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

export interface OwnedPromptPilotNode {
  readonly conversationId: string | undefined;
  readonly children: { values(): IterableIterator<OwnedPromptPilotNode> };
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
  setPromptListener(listener: (() => void) | undefined): void;
}

function allNodes(root: OwnedPromptPilotNode): OwnedPromptPilotNode[] {
  return [root, ...root.children.values()];
}

function activeNodeFor(
  root: OwnedPromptPilotNode,
  conversationId: string,
):
  | { readonly claim: ClaimGrant; readonly session: ProviderOwnedSession }
  | undefined {
  for (const node of allNodes(root)) {
    if (node.conversationId !== conversationId) continue;
    const state = node.promptState();
    if (state) return state;
  }
  return undefined;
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
      inspect: (sessionId): PromptSessionSnapshot | undefined => {
        const active = activeNodeFor(options.pilot, sessionId);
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
        const active = activeNodeFor(options.pilot, sessionId);
        if (!active) return { status: "closed" };
        return active.session.answer(request, signal);
      },
      hasOpenPrompts,
    },
  });
  options.pilot.setPromptListener(() => {
    pump.notifyPromptState(hasOpenPrompts());
  });
  return {
    drainOnce: (signal) => pump.drainOnce(signal),
    wake: () => pump.wake(),
    notifyPromptState: (hasOpen) => pump.notifyPromptState(hasOpen),
    close: async () => {
      options.pilot.setPromptListener(undefined);
      await pump.close();
    },
  };
}

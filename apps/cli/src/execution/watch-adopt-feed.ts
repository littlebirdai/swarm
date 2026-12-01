import { ownedChildKey } from "./codex-owned-children.js";
import type { ExecutionConvexTransport } from "./convexControlPlane.js";
import type { EnsureBindingRequest } from "./types.js";
import { WatchAdoptRunner, type Adoption } from "./watch-adopt.js";
import { parseEnsureRequest } from "./work-feed-parser.js";

function isAccepted(result: unknown) {
  return (
    typeof result === "object" &&
    result !== null &&
    "ok" in result &&
    result.ok === true
  );
}

export class WatchAdoptFeed {
  private readonly adoptionStarts = new Map<string, number>();
  private unsubscribe?: () => void;
  private closed = false;
  private readonly chains = new Map<string, Promise<void>>();

  constructor(
    private readonly options: {
      transport: ExecutionConvexTransport;
      ownerDeviceId: string;
      daemonBootId: string;
      launchOwned: (
        request: EnsureBindingRequest,
      ) => Promise<{ epoch: number }>;
      closeUnclaimed: (
        conversationId: string,
        epoch: number,
      ) => Promise<void> | undefined;
      log: (message: string) => void;
    },
  ) {}

  start(): void {
    if (this.closed || this.unsubscribe) return;
    const { options } = this;
    const { transport } = options;
    const scope = {
      owner_device_id: options.ownerDeviceId,
      daemon_boot_id: options.daemonBootId,
    };
    const argsFor = ({ conversationId, adoptEpoch }: Adoption) => ({
      ...scope,
      conversation_id: conversationId,
      adopt_epoch: adoptEpoch,
    });
    const runner = new WatchAdoptRunner({
      claimAdopt: async (adoption) => {
        const result = (await transport.executionControlMutation(
          "sessionAdopt:claimAdopt",
          argsFor(adoption),
        )) as { ok: true; request: unknown } | { ok: false; error: string };
        return result.ok
          ? { ok: true, request: parseEnsureRequest(result.request) }
          : result;
      },
      launchOwned: (request) => {
        this.adoptionStarts.set(
          request.target.conversationId,
          request.target.epoch,
        );
        return options.launchOwned(request);
      },
      completeAdopt: async (adoption, epoch) => {
        let result: unknown;
        try {
          result = await transport.executionControlMutation(
            "sessionAdopt:completeAdopt",
            {
              ...argsFor(adoption),
              binding_epoch: epoch,
            },
          );
          return result;
        } finally {
          if (!isAccepted(result)) {
            if (this.adoptionStarts.get(adoption.conversationId) === epoch)
              this.adoptionStarts.delete(adoption.conversationId);
            await options.closeUnclaimed(adoption.conversationId, epoch);
          }
        }
      },
      failAdopt: async (adoption, reason) => {
        const result = await transport.executionControlMutation(
          "sessionAdopt:failAdopt",
          {
            ...argsFor(adoption),
            reason,
          },
        );
        if (
          this.adoptionStarts.get(adoption.conversationId) ===
          adoption.adoptEpoch
        ) {
          this.adoptionStarts.delete(adoption.conversationId);
          await options.closeUnclaimed(
            adoption.conversationId,
            adoption.adoptEpoch,
          );
        }
        return result;
      },
    });
    this.unsubscribe = transport.subscribeExecutionControlQuery?.(
      "sessionAdopt:listAdoptions",
      scope,
      (value) => {
        if (!Array.isArray(value) || this.closed) return;
        for (const adoption of value as Adoption[])
          this.enqueue(adoption.conversationId, () => runner.run(adoption));
      },
    );
  }

  private enqueue(conversationId: string, run: () => Promise<void>): void {
    const next = (this.chains.get(conversationId) ?? Promise.resolve())
      .then(() => (this.closed ? undefined : run()))
      .catch((error) => this.options.log(`[session-adopt] ${String(error)}`))
      .finally(() => {
        if (this.chains.get(conversationId) === next)
          this.chains.delete(conversationId);
      });
    this.chains.set(conversationId, next);
  }

  retain(
    active: ReadonlySet<string>,
    present?: Set<string>,
  ): ReadonlySet<string> {
    if (this.adoptionStarts.size === 0) return active;
    const children = new Set(active);
    for (const [id, epoch] of this.adoptionStarts) {
      const key = ownedChildKey(id, epoch);
      if (active.has(key)) this.adoptionStarts.delete(id);
      else {
        present?.add(id);
        children.add(key);
      }
    }
    return children;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.unsubscribe?.();
    await Promise.all(this.chains.values());
  }
}

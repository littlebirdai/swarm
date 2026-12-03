import type { RelayHub } from "@codecast/relay-contract";
import { Service } from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import type { Publication } from "./signals";

export interface HubSubscriber {
  offer: (publication: Publication) => boolean;
  settle: Effect.Effect<void>;
}

export interface HubSubscription {
  publish: (publication: Publication) => Effect.Effect<void>;
  latest: () => Publication | undefined;
  close: Effect.Effect<void>;
}

type Hub = { subscribers: Map<HubSubscriber, string>; latest?: Publication };

export function hubKey(hub: RelayHub): string {
  return `${hub.kind}:${hub.id}`;
}

export class HubRegistry extends Service<
  HubRegistry,
  {
    subscribe: (
      hub: RelayHub,
      subjectKey: string,
      subscriber: HubSubscriber,
      connectionScope: Scope.Scope,
    ) => Effect.Effect<HubSubscription | null>;
  }
>()("@codecast/relay/HubRegistry") {
  static layer(maxHubs: number, maxSubscribers: number) {
    return Layer.effect(
      HubRegistry,
      Effect.sync(() => {
        const hubs = new Map<string, Hub>();
        const maxPerSubject = Math.max(1, Math.floor(maxSubscribers / 2));

        const subscribe = Effect.fn("HubRegistry.subscribe")(function* (
          hub: RelayHub,
          subjectKey: string,
          subscriber: HubSubscriber,
          connectionScope: Scope.Scope,
        ) {
          const key = hubKey(hub);
          let entry = hubs.get(key);
          if (!entry) {
            if (hubs.size >= maxHubs) return null;
            entry = { subscribers: new Map() };
            hubs.set(key, entry);
          }
          const current = entry;
          const { subscribers } = current;
          if (subscribers.size >= maxSubscribers) return null;
          let subjectCount = 0;
          for (const subject of subscribers.values()) {
            if (subject === subjectKey) subjectCount++;
          }
          if (subjectCount >= maxPerSubject) return null;

          const scope = yield* Scope.fork(connectionScope);
          subscribers.set(subscriber, subjectKey);
          yield* Scope.addFinalizer(
            scope,
            Effect.sync(() => {
              subscribers.delete(subscriber);
              if (subscribers.size === 0) hubs.delete(key);
            }),
          );

          const publish = Effect.fn("HubSubscription.publish")(function* (
            publication: Publication,
          ) {
            if (publication.frame.type === "terminal_frame")
              current.latest = publication;
            const due: Effect.Effect<void>[] = [];
            for (const recipient of subscribers.keys())
              if (recipient.offer(publication)) due.push(recipient.settle);
            for (const settle of due) yield* settle;
          });
          return {
            publish,
            latest: () => current.latest,
            close: Scope.close(scope, Exit.succeed(undefined)),
          };
        });

        return HubRegistry.of({ subscribe });
      }),
    );
  }
}

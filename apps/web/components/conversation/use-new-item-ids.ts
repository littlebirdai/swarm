import type { RefObject } from "react";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { isConvexId } from "../../store/inboxStore";
import type { Message, TimelineItem } from "./types";

const HYDRATION_SETTLE_MS = 1500;
const MAX_ANIMATED_ITEMS = 20;
const NEW_ITEM_ANIMATION_MS = 400;

function timelineItemId(item: TimelineItem): string {
  if (item.type === "message") return (item.data as Message)._id;
  if (item.type === "commit")
    return `commit-${(item.data as any).sha || (item.data as any)._id}`;
  if (item.type === "external_event") return `event-${(item.data as any)._id}`;
  return `pr-${(item.data as any)._id}`;
}

function matchesLegacyItemId(item: TimelineItem, id: string): boolean {
  if (item.type === "message") return (item.data as Message)._id === id;
  if (item.type === "commit")
    return `commit-${(item.data as any).sha || (item.data as any)._id}` === id;
  return `pr-${(item.data as any)._id}` === id;
}

export interface NewItemIdsInput {
  timeline: TimelineItem[];
  knownItemIdsRef: RefObject<Set<string>>;
  newItemIdsRef: RefObject<Set<string>>;
  mountTimeRef: RefObject<number>;
  isPaginatingRef: RefObject<boolean>;
}

export function useNewItemIds({
  timeline,
  knownItemIdsRef,
  newItemIdsRef,
  mountTimeRef,
  isPaginatingRef,
}: NewItemIdsInput) {
  useWatchEffect(() => {
    const currentIds = new Set(timeline.map(timelineItemId));
    const isSettling = Date.now() - mountTimeRef.current < HYDRATION_SETTLE_MS;
    if (
      knownItemIdsRef.current.size > 0 &&
      !isPaginatingRef.current &&
      !isSettling
    ) {
      const fresh = new Set<string>();
      for (const id of currentIds) {
        if (knownItemIdsRef.current.has(id)) continue;
        if (isConvexId(id)) {
          const item = timeline.find((i) => matchesLegacyItemId(i, id));
          if (
            item?.type === "message" &&
            (item.data as Message).role === "user"
          )
            continue;
        }
        fresh.add(id);
      }
      if (fresh.size > 0 && fresh.size <= MAX_ANIMATED_ITEMS) {
        newItemIdsRef.current = fresh;
        knownItemIdsRef.current = currentIds;
        const timer = setTimeout(() => {
          newItemIdsRef.current = new Set();
        }, NEW_ITEM_ANIMATION_MS);
        return () => clearTimeout(timer);
      }
    }
    knownItemIdsRef.current = currentIds;
  }, [timeline, knownItemIdsRef, newItemIdsRef, mountTimeRef, isPaginatingRef]);
}

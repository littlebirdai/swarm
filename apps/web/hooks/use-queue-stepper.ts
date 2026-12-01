import { useCallback, useMemo, useRef, useState } from "react";
import type { QueueItem } from "../lib/decisionQueue";
import type { DecisionStepper } from "./useDecisionQueue";
import { useWatchEffect } from "./useWatchEffect";

type Anchor = { key: string; index: number };

function entryIndex(
  queue: readonly QueueItem[],
  initialKey: string | null | undefined,
  initialConversationId: string | null | undefined,
): number {
  if (initialKey) {
    const byKey = queue.findIndex((i) => i.key === initialKey);
    if (byKey >= 0) return byKey;
  }
  if (initialConversationId)
    return queue.findIndex((i) => i.conversationId === initialConversationId);
  return -1;
}

export function queuePosition(
  queue: readonly QueueItem[],
  anchor: Anchor | null,
  initialKey?: string | null,
  initialConversationId?: string | null,
): number {
  if (queue.length === 0) return 0;
  if (anchor) {
    const held = queue.findIndex((i) => i.key === anchor.key);
    if (held >= 0) return held;
    return Math.min(anchor.index, queue.length - 1);
  }
  return Math.max(0, entryIndex(queue, initialKey, initialConversationId));
}

export function useQueueStepper(
  queue: readonly QueueItem[],
  {
    initialKey,
    initialConversationId,
    onExit,
  }: {
    initialKey?: string | null;
    initialConversationId?: string | null;
    onExit?: () => void;
  },
): {
  current: QueueItem | undefined;
  position: number;
  stepper: DecisionStepper | null;
  resolvedCount: number;
} {
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const [resolvedCount, setResolvedCount] = useState(0);
  const position = queuePosition(
    queue,
    anchor,
    initialKey,
    initialConversationId,
  );
  const current = queue[position];
  const currentKey = current?.key;
  const counted = useRef(new Set<string>());

  useWatchEffect(() => {
    if (!anchor || counted.current.has(anchor.key)) return;
    if (queue.some((item) => item.key === anchor.key)) return;
    counted.current.add(anchor.key);
    setResolvedCount((n) => n + 1);
  }, [queue, anchor]);

  useWatchEffect(() => {
    if (!currentKey) return;
    setAnchor((held) =>
      held?.key === currentKey && held.index === position
        ? held
        : { key: currentKey, index: position },
    );
  }, [currentKey, position]);

  const advance = useCallback(
    (leavingKey: string) => {
      if (!counted.current.has(leavingKey)) {
        counted.current.add(leavingKey);
        setResolvedCount((n) => n + 1);
      }
      const i = queue.findIndex((it) => it.key === leavingKey);
      const next = queue.find((it, j) => j > i && it.key !== leavingKey);
      const wrap = queue.find((it) => it.key !== leavingKey);
      setAnchor(
        next
          ? { key: next.key, index: Math.max(i, 0) }
          : { key: wrap?.key ?? leavingKey, index: 0 },
      );
    },
    [queue],
  );

  const step = useCallback(
    (by: 1 | -1) => {
      if (queue.length === 0) return;
      const index = (position + by + queue.length) % queue.length;
      const target = queue[index];
      if (target) setAnchor({ key: target.key, index });
    },
    [queue, position],
  );
  const onSkip = useCallback(() => step(1), [step]);
  const onPrev = useCallback(() => step(-1), [step]);

  const stepper = useMemo<DecisionStepper | null>(
    () =>
      current
        ? {
            position: position + 1,
            total: queue.length,
            onDone: () => advance(current.key),
            onSkip,
            onPrev,
            onExit,
            item: current,
          }
        : null,
    [current, position, queue.length, advance, onSkip, onPrev, onExit],
  );

  return { current, position, stepper, resolvedCount };
}

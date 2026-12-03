import { useCallback, useMemo, useState } from "react";
import { useQueries, type RequestForQueries } from "convex/react";
import { getFunctionName, makeFunctionReference } from "convex/server";
import type {
  FunctionArgs,
  FunctionReference,
  FunctionReturnType,
} from "convex/server";
import { convexToJson, jsonToConvex, type Value } from "convex/values";

import { useWatchEffect } from "./use-watch-effect";

export const queryCircuitOpenError = new Error(
  "Query did not resolve within the deadline; subscription dropped.",
);

const REMEMBER_MAX = 60;
const remembered = new Map<string, unknown>();
export function _resetRememberedResults(): void {
  remembered.clear();
}
const argsKey = (args: Record<string, Value>) =>
  JSON.stringify(convexToJson(args));

export function rememberedResult<Query extends FunctionReference<"query">>(
  query: Query,
  args: FunctionArgs<Query>,
): FunctionReturnType<Query> | undefined {
  return remembered.get(
    `${getFunctionName(query)}:${argsKey(args as Record<string, Value>)}`,
  ) as FunctionReturnType<Query> | undefined;
}

export function useQueryNoThrow<Query extends FunctionReference<"query">>(
  query: Query,
  args: FunctionArgs<Query> | "skip",
  opts?: { breakAfterMs?: number; remember?: boolean },
): {
  data: FunctionReturnType<Query> | undefined;
  error: Error | undefined;
  retry: () => void;
} {
  const skip = args === "skip";
  const queryName = getFunctionName(query);
  const argsJson = argsKey(skip ? {} : (args as Record<string, Value>));
  const key = `${queryName}:${argsJson}`;
  const [brokenKey, setBrokenKey] = useState<string | null>(null);
  const [pausedKey, setPausedKey] = useState<string | null>(null);
  const broken = !skip && brokenKey === key;
  const paused = !skip && pausedKey === key;
  const subscribed = !skip && !broken && !paused;
  const queries = useMemo<RequestForQueries>(
    () =>
      subscribed
        ? {
            value: {
              query: makeFunctionReference<"query">(queryName),
              args: jsonToConvex(JSON.parse(argsJson)) as Record<string, Value>,
            },
          }
        : ({} as RequestForQueries),
    [argsJson, queryName, subscribed],
  );
  const results = useQueries(queries);
  const live = subscribed ? results.value : undefined;
  const loading = subscribed && live === undefined;
  const remember = !!opts?.remember;
  if (remember && live !== undefined && !(live instanceof Error)) {
    remembered.delete(key);
    remembered.set(key, live);
    if (remembered.size > REMEMBER_MAX)
      remembered.delete(remembered.keys().next().value!);
  }
  const value = loading && remember ? remembered.get(key) : live;

  useWatchEffect(() => {
    if (paused) setPausedKey(null);
  }, [paused]);
  const retry = useCallback(() => {
    setBrokenKey(null);
    setPausedKey(key);
  }, [key]);

  const breakAfterMs = opts?.breakAfterMs;
  useWatchEffect(() => {
    if (!breakAfterMs || !loading) return;
    const timer = setTimeout(() => setBrokenKey(key), breakAfterMs);
    return () => clearTimeout(timer);
  }, [key, loading, breakAfterMs]);

  if (broken) return { data: undefined, error: queryCircuitOpenError, retry };
  if (value instanceof Error) return { data: undefined, error: value, retry };
  return { data: value, error: undefined, retry };
}

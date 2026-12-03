import { useEffect, type DependencyList } from "react";

export const useWatchEffect: (
  effect: () => void | (() => void),
  deps?: DependencyList,
) => void = useEffect;

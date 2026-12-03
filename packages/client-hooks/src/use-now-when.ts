import { useRef, useState } from "react";

import { subscribeCoarseTick } from "./use-coarse-now";
import { useWatchEffect } from "./use-watch-effect";

export function useNowWhen(
  sig: (now: number) => string,
  intervalMs: number,
): number {
  const [now, setNow] = useState(() => Date.now());
  const sigRef = useRef(sig);
  sigRef.current = sig;
  const renderedSigRef = useRef("");
  renderedSigRef.current = sig(now);
  useWatchEffect(
    () =>
      subscribeCoarseTick(intervalMs, () => {
        const t = Date.now();
        if (sigRef.current(t) !== renderedSigRef.current) setNow(t);
      }),
    [intervalMs],
  );
  return now;
}

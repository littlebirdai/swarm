const LATE_STOP_WAIT_MS = 5_000;

export async function settleWithin(
  work: Promise<unknown>,
  limitMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), limitMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([
      work.then(
        () => true,
        () => true,
      ),
      timedOut,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export type BootStop = {
  stopped(stopStartedPart?: () => unknown): boolean;
  settled(): Promise<void>;
};

export function createBootStop(
  shuttingDown: () => boolean,
  log: (message: string) => void,
  lateStopWaitMs = LATE_STOP_WAIT_MS,
): BootStop {
  const lateStops: Promise<void>[] = [];
  return {
    stopped(stopStartedPart) {
      if (!shuttingDown()) return false;
      if (stopStartedPart)
        lateStops.push(
          Promise.resolve()
            .then(stopStartedPart)
            .then(
              () => undefined,
              (err) =>
                log(
                  `[BOOT] A part that started during the shutdown did not stop: ${err instanceof Error ? err.message : String(err)}`,
                ),
            ),
        );
      return true;
    },
    async settled() {
      const drain = (async () => {
        for (let next = lateStops.shift(); next; next = lateStops.shift())
          await next;
      })();
      if (!(await settleWithin(drain, lateStopWaitMs)))
        log(
          `[BOOT] The parts that started during the shutdown did not stop within ${lateStopWaitMs}ms; the shutdown continues`,
        );
    },
  };
}

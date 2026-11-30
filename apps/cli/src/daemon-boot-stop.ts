export type BootStop = {
  stopped(stopStartedPart?: () => unknown): boolean;
  settled(): Promise<void>;
};

export function createBootStop(
  shuttingDown: () => boolean,
  log: (message: string) => void,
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
      for (let next = lateStops.shift(); next; next = lateStops.shift())
        await next;
    },
  };
}

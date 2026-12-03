import { writeFileAtomic, writeFileAtomicAsync } from "./fsAtomic.js";

export type CoalescedFileWriter = {
  write(render: () => string | Promise<string>): Promise<void>;
  idle(): Promise<void>;
  dirty(): boolean;
  writeSync(text: string): void;
};

export function createCoalescedFileWriter(
  file: string,
  opts: {
    mode?: number;
    onCommitted?: () => void | Promise<void>;
    onError?: (err: unknown) => void;
  } = {},
): CoalescedFileWriter {
  let next: (() => string | Promise<string>) | null = null;
  let nextWaiters: (() => void)[] = [];
  let running: Promise<void> | null = null;

  const drain = async (): Promise<void> => {
    await Promise.resolve();
    while (next) {
      const render = next;
      const waiters = nextWaiters;
      next = null;
      nextWaiters = [];
      try {
        await writeFileAtomicAsync(file, await render(), { mode: opts.mode });
        await opts.onCommitted?.();
      } catch (err) {
        opts.onError?.(err);
      }
      for (const resolve of waiters) resolve();
    }
    running = null;
  };

  return {
    write(render) {
      next = render;
      const done = new Promise<void>((resolve) => nextWaiters.push(resolve));
      running ??= drain();
      return done;
    },
    idle: () => running ?? Promise.resolve(),
    dirty: () => running !== null || next !== null,
    writeSync(text) {
      const superseded = nextWaiters;
      next = null;
      nextWaiters = [];
      writeFileAtomic(file, text, { mode: opts.mode });
      for (const resolve of superseded) resolve();
    },
  };
}

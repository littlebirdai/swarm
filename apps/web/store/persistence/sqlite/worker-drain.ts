import { within } from "./cache-locks";

export async function drainWorker(deps: {
  isCurrent(): boolean;
  flush?(): Promise<void>;
  close?(): Promise<void> | undefined;
  done(): void;
}) {
  try {
    await within(
      new AbortController().signal,
      150,
      new Error("SQLite drain timed out"),
      async () => {
        await deps.flush?.();
        if (deps.isCurrent()) await deps.close?.();
      },
    );
  } catch {}
  if (deps.isCurrent()) deps.done();
}

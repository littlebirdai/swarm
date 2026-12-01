import { isOpfsContentionOrQuotaError, isQuotaError } from "./driver";
import { SAH_CONTENTION_RETRY_MS } from "./opfs-copy";

export async function retryPoolCopy<T>(
  copy: () => Promise<T>,
  removePartial: () => Promise<void>,
  cleanupQuota: () => Promise<void>,
  wait: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<T> {
  let contention = 0;
  let quotaRetried = false;
  for (;;) {
    try {
      return await copy();
    } catch (error) {
      if (isQuotaError(error)) {
        if (quotaRetried) throw error;
        quotaRetried = true;
        await removePartial();
        await cleanupQuota();
      } else {
        if (!isOpfsContentionOrQuotaError(error)) throw error;
        await removePartial();
        const delay =
          SAH_CONTENTION_RETRY_MS[
            Math.min(contention++, SAH_CONTENTION_RETRY_MS.length - 1)
          ]!;
        await wait(delay);
      }
    }
  }
}

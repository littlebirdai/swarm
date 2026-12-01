import { expect, jest, test } from "bun:test";
import { createJournalRetry } from "./journal-retry";

test("journal retry waits for eligibility and pauses timer retries on detachment", async () => {
  jest.useFakeTimers();
  let attempts = 0;
  let writable = false;
  const queue = createJournalRetry(
    { current: () => "A", epoch: () => 0 },
    () => {},
    () => {},
  );
  const write = {
    accountId: "A",
    authEpoch: 0,
    async write() {
      attempts++;
      if (!writable) throw new Error("Unavailable");
    },
  };
  try {
    queue.setEligible(false);
    expect(await queue.enqueue(write)).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(1000);
    expect(await queue.enqueue({ ...write })).toBe(false);
    expect(attempts).toBe(1);

    queue.setEligible(true);
    await queue.retry();
    expect(attempts).toBe(2);
    expect(jest.getTimerCount()).toBe(1);
    queue.setEligible(false);
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(2000);
    expect(attempts).toBe(2);

    writable = true;
    queue.setEligible(true);
    await queue.retry();
    expect(attempts).toBe(4);
  } finally {
    jest.useRealTimers();
  }
});

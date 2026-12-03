import { expect, test } from "bun:test";

import { useNowWhen } from "../src/use-now-when";
import { openDomRoot } from "./dom-root";

const INTERVAL = 25;

test("N rows share one timer and re-render only on a threshold crossing", async () => {
  const realSetInterval = globalThis.setInterval;
  let intervals = 0;
  globalThis.setInterval = ((fn: () => void, ms?: number) => {
    if (ms === INTERVAL) intervals++;
    return realSetInterval(fn, ms);
  }) as typeof setInterval;
  const start = Date.now();
  const renders = [0, 0, 0, 0, 0];
  function Row({ i }: { i: number }) {
    renders[i]++;
    useNowWhen(
      (now) => (i === 0 && now - start > 60 ? "late" : "early"),
      INTERVAL,
    );
    return null;
  }
  const root = await openDomRoot();
  try {
    await root.render(
      <>
        {renders.map((_, i) => (
          <Row key={i} i={i} />
        ))}
      </>,
    );
    expect(intervals).toBe(1);
    await root.act(async () => {
      await new Promise((r) => setTimeout(r, 160));
    });
    expect(renders[0]).toBe(2);
    expect(renders.slice(1)).toEqual([1, 1, 1, 1]);
  } finally {
    await root.close();
    globalThis.setInterval = realSetInterval;
  }
});

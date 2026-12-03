import { afterEach, describe, expect, it } from "bun:test";
import {
  SINK_BUFFER_LIMIT,
  _resetSinkForTests,
  captureErrorViaSink,
  getAnalyticsSink,
  keepReplayViaSink,
  setAnalyticsSink,
  trackViaSink,
  type AnalyticsSink,
} from "./sink";

type Call = [string, ...unknown[]];

function recordingSink(withReplay = true): { sink: AnalyticsSink; calls: Call[] } {
  const calls: Call[] = [];
  const sink: AnalyticsSink = {
    track: (event, properties) => calls.push(["track", event, properties]),
    captureError: (error, context) => calls.push(["captureError", error.message, context]),
  };
  if (withReplay) sink.keepReplay = (reason) => calls.push(["keepReplay", reason]);
  return { sink, calls };
}

afterEach(() => _resetSinkForTests());

describe("analytics sink", () => {
  it("has no sink before one is registered", () => {
    expect(getAnalyticsSink()).toBeNull();
  });

  it("holds calls made before registration and replays them in order", () => {
    trackViaSink("early_event", { n: 1 });
    captureErrorViaSink(new Error("boom"), { where: "boot" });
    keepReplayViaSink("error");
    const { sink, calls } = recordingSink();
    setAnalyticsSink(sink);
    expect(getAnalyticsSink()).toBe(sink);
    expect(calls).toEqual([
      ["track", "early_event", { n: 1 }],
      ["captureError", "boom", { where: "boot" }],
      ["keepReplay", "error"],
    ]);
  });

  it("sends calls made after registration straight to the sink", () => {
    const { sink, calls } = recordingSink();
    setAnalyticsSink(sink);
    trackViaSink("late_event");
    captureErrorViaSink(new Error("late"));
    keepReplayViaSink("rage_click");
    expect(calls).toEqual([
      ["track", "late_event", undefined],
      ["captureError", "late", undefined],
      ["keepReplay", "rage_click"],
    ]);
  });

  it("keeps only the newest calls when nothing registers", () => {
    for (let i = 0; i < SINK_BUFFER_LIMIT + 5; i++) trackViaSink(`event_${i}`);
    const { sink, calls } = recordingSink();
    setAnalyticsSink(sink);
    expect(calls).toHaveLength(SINK_BUFFER_LIMIT);
    expect(calls[0]).toEqual(["track", "event_5", undefined]);
    expect(calls.at(-1)).toEqual(["track", `event_${SINK_BUFFER_LIMIT + 4}`, undefined]);
  });

  it("does not replay held calls a second time to a later sink", () => {
    trackViaSink("once");
    const first = recordingSink();
    setAnalyticsSink(first.sink);
    const second = recordingSink();
    setAnalyticsSink(second.sink);
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(0);
  });

  it("continues the replay when one held call throws", () => {
    trackViaSink("bad");
    trackViaSink("good");
    const calls: string[] = [];
    setAnalyticsSink({
      track: (event) => {
        if (event === "bad") throw new Error("refused");
        calls.push(event);
      },
      captureError: () => {},
    });
    expect(calls).toEqual(["good"]);
  });

  it("ignores keepReplay when the sink has no replay", () => {
    const { sink, calls } = recordingSink(false);
    setAnalyticsSink(sink);
    keepReplayViaSink("error");
    expect(calls).toEqual([]);
  });

  it("forgets the sink and held calls on reset", () => {
    trackViaSink("held");
    _resetSinkForTests();
    const { sink, calls } = recordingSink();
    setAnalyticsSink(sink);
    expect(calls).toEqual([]);
  });
});

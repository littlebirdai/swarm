import { afterEach, expect, test } from "bun:test";
import { _resetSinkForTests, setAnalyticsSink } from "@platform/analytics/sink";
import { captureError, track } from "../src/track";

afterEach(() => _resetSinkForTests());

test("track and captureError reach the sink the app installs, even when called first", () => {
  const seen: unknown[] = [];
  const error = new Error("boom");
  captureError(error, { where: "test" });
  setAnalyticsSink({
    track: (event, properties) => seen.push(["track", event, properties]),
    captureError: (err, context) => seen.push(["error", err, context]),
  });
  track("synclog_resync", { count: 2 });
  expect(seen).toEqual([
    ["error", error, { where: "test" }],
    ["track", "synclog_resync", { count: 2 }],
  ]);
});

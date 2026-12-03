import { describe, expect, it } from "bun:test";
import * as platformNative from "@platform/analytics/native";
import { captureError } from "./analytics.native";

describe("analytics.native captureError", () => {
  it("is the platform native captureError, which holds errors until init and then sends them to Sentry", () => {
    expect(captureError).toBe(platformNative.captureError);
  });
});

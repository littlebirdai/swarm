import { expect, test } from "bun:test";
import * as edge from "@codecast/edge-contract";
import { expectParseError } from "./assertions";
import stopped from "./fixtures/move.source-stopped.json";

test("a source stop names the move, the run lease, the boot and the runtime", () => {
  for (const field of [
    "session",
    "run",
    "fencing_token",
    "move_id",
    "boot",
    "runtime",
  ]) {
    const { [field as keyof typeof stopped.request]: _missing, ...partial } =
      stopped.request;
    expectParseError(
      edge.parseMoveSourceStoppedRequest(partial),
      "missing_field",
      `$.${field}`,
    );
  }
  for (const [field, value] of [
    ["v", 2],
    ["run", 0],
    ["move_id", ""],
    ["boot", ""],
    ["runtime", ""],
  ] as const) {
    const result = edge.parseMoveSourceStoppedRequest({
      ...stopped.request,
      [field]: value,
    });
    expect(result.ok).toBe(false);
  }
  expect(
    edge.parseMoveSourceStoppedRequest({ ...stopped.request, extra: true }).ok,
  ).toBe(false);
  expect(
    edge.parseMoveSourceStoppedResponse({ v: 1, status: "released" }).ok,
  ).toBe(false);
});

test("a parked source stop omits the runtime and lease", () => {
  const { runtime, fencing_token, ...scope } = stopped.request;
  const parked = { ...scope, v: 1, parked: true } as const;
  expect(edge.parseMoveSourceStoppedRequest(parked)).toEqual({
    ok: true,
    value: parked,
  });
  for (const mixed of [
    { ...parked, runtime },
    { ...parked, fencing_token },
  ])
    expectParseError(
      edge.parseMoveSourceStoppedRequest(mixed),
      "invalid_value",
      "$",
    );
});

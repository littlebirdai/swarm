import { expect, test } from "bun:test";
import { safeReturnTo } from "./returnTo";

test("a path on this site is followed as given", () => {
  for (const path of [
    "/inbox",
    "/share/abc-123",
    "/conversation/c1?share=t%2B1#msg-4",
  ])
    expect(safeReturnTo(path, "/home")).toBe(path);
});

test("anything that leaves the site, or holds a control character, goes to the fallback", () => {
  for (const raw of [
    "https://evil.example",
    "//evil.example",
    "/\\evil.example",
    "/\tevil.example",
    "/\t/evil.example",
    "/\n/evil.example",
    "/\r/evil.example",
    "\t//evil.example",
    "/inbox\u0000",
    "/inbox\u007f",
    "evil.example",
    "",
    null,
    undefined,
  ])
    expect(safeReturnTo(raw, "/home")).toBe("/home");
});

import { expect, test } from "bun:test";
import { safeReturnTo } from "./returnTo";

test("a path on this site is followed as given", () => {
  for (const path of [
    "/inbox",
    "/share/abc-123",
    "/conversation/c1?share=t%2B1#msg-4",
    "/search?q=%2Fpath%5Cname",
    "/docs/a%20b",
  ])
    expect(safeReturnTo(path, "/home")).toBe(path);
});

test("anything that leaves the site, holds a control character or a backslash, or starts with an encoded slash goes to the fallback", () => {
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
    "/%2fevil.example",
    "/%2F%2Fevil.example",
    "/%5cevil.example",
    "/%5Cevil.example",
    "/inbox\\evil",
    "/share/tok?next=\\evil",
    "evil.example",
    "",
    null,
    undefined,
  ])
    expect(safeReturnTo(raw, "/home")).toBe("/home");
});

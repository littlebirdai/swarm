import { expect, test } from "bun:test";
import { transformImageCache } from "../imageCacheCodec.js";
import { decodeImageBase64, detectImageMediaType } from "../imagePayload.js";

test("image codec preserves sniff and base64 validation including original whitespace", () => {
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  expect(detectImageMediaType(png)).toBe("image/png");
  expect(
    decodeImageBase64(" \n" + png.toString("base64") + "\t")?.data,
  ).toEqual(png);
  for (const input of ["", "a", "AB==", "not base64", "AAAA"])
    expect(decodeImageBase64(input)).toBeNull();
});

test("cache codec retains map shape, pruning, deleted-path lookup and malformed JSON preimage default", () => {
  const initial = Buffer.from("{bad");
  const stored = transformImageCache(initial, {
    action: "store",
    hash: "h",
    absPath: "/deleted",
    storageId: "s",
    url: "u",
    at: 1,
  }) as Buffer;
  expect(transformImageCache(stored, { action: "hash", key: "h" })).toEqual({
    storageId: "s",
    url: "u",
    at: 1,
  });
  expect(
    transformImageCache(stored, { action: "path", key: "/deleted" }),
  ).toEqual({ storageId: "s", url: "u", at: 1 });
  const entries = Object.fromEntries(
    Array.from({ length: 500 }, (_, i) => [
      "h" + i,
      { storageId: "s", url: "u", at: i },
    ]),
  );
  const pruned = JSON.parse(
    (
      transformImageCache(
        Buffer.from(JSON.stringify({ byHash: entries, byPath: {} })),
        { action: "store", hash: "new", storageId: "new", url: "new", at: 501 },
      ) as Buffer
    ).toString(),
  );
  expect(Object.keys(pruned.byHash)).toHaveLength(500);
  expect(pruned.byHash.h0).toBeUndefined();
  expect(pruned.byHash.new.at).toBe(501);
});

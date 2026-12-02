import { describe, expect, test } from "bun:test";
import {
  extCollectionForObjectKind,
  extCollectionCapability,
  projectExtRowKeys,
  validateExtCollection,
  validateExtCollections,
  validateExtRowFields,
  type ExtCollectionDecl,
} from "../src/ext-collections";

const CARDS = {
  name: "cards",
  prefix: "card",
  home: "workspace",
  fields: {
    lane: { type: "enum", options: ["todo", "doing", "done"] },
    points: { type: "number" },
    blocked: { type: "bool" },
    link: { type: "url" },
    owner: { type: "string" },
  },
  index: ["lane", "owner", "points", "blocked"],
};

function decl(): ExtCollectionDecl {
  const r = validateExtCollection(CARDS);
  if (!r.ok) throw new Error(r.errors.join("; "));
  return r.collection;
}

describe("validateExtCollection", () => {
  test("accepts a full declaration", () => {
    expect(decl()).toEqual(CARDS as ExtCollectionDecl);
  });

  test("rejects reserved and malformed prefixes", () => {
    for (const prefix of ["ct", "pl", "tr", "x", "Card", "toolongprefix"]) {
      const r = validateExtCollection({ ...CARDS, prefix });
      expect(r.ok).toBe(false);
    }
  });

  test("rejects more than four indexed fields", () => {
    const r = validateExtCollection({
      ...CARDS,
      fields: { ...CARDS.fields, extra: { type: "string" } },
      index: ["lane", "owner", "points", "blocked", "extra"],
    });
    expect(r.ok ? [] : r.errors).toContain(
      "cards: at most 4 indexed fields (k1 to k4)",
    );
  });

  test("rejects an index on an undeclared field and a repeated index", () => {
    expect(validateExtCollection({ ...CARDS, index: ["nope"] }).ok).toBe(false);
    expect(
      validateExtCollection({ ...CARDS, index: ["lane", "lane"] }).ok,
    ).toBe(false);
  });

  test("rejects bad names, homes, types and enum options", () => {
    expect(validateExtCollection({ ...CARDS, name: "Cards" }).ok).toBe(false);
    expect(validateExtCollection({ ...CARDS, home: "team" }).ok).toBe(false);
    expect(
      validateExtCollection({
        ...CARDS,
        fields: { a: { type: "date" } },
        index: [],
      }).ok,
    ).toBe(false);
    expect(
      validateExtCollection({
        ...CARDS,
        fields: { a: { type: "enum" } },
        index: [],
      }).ok,
    ).toBe(false);
    expect(
      validateExtCollection({
        ...CARDS,
        fields: { a: { type: "string", options: ["x"] } },
        index: [],
      }).ok,
    ).toBe(false);
    expect(validateExtCollection(null).ok).toBe(false);
  });

  test("bounds the number of collections and enum options", () => {
    const many = Array.from({ length: 33 }, (_, i) => ({
      ...CARDS,
      name: `c${i}`,
      prefix: `p${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`,
    }));
    expect(validateExtCollections(many).ok).toBe(false);
    expect(validateExtCollections(many.slice(0, 32)).ok).toBe(true);
    const options = Array.from({ length: 65 }, (_, i) => `o${i}`);
    expect(
      validateExtCollection({
        ...CARDS,
        fields: { lane: { type: "enum", options } },
        index: [],
      }).ok,
    ).toBe(false);
    expect(
      validateExtCollection({
        ...CARDS,
        fields: { lane: { type: "enum", options: options.slice(0, 64) } },
        index: [],
      }).ok,
    ).toBe(true);
  });

  test("a list rejects repeated names and prefixes", () => {
    expect(validateExtCollections([CARDS, CARDS]).ok).toBe(false);
    expect(
      validateExtCollections([CARDS, { ...CARDS, name: "other" }]).ok,
    ).toBe(false);
    expect(
      validateExtCollections([
        CARDS,
        { ...CARDS, name: "other", prefix: "oth" },
      ]).ok,
    ).toBe(true);
  });
});

describe("validateExtRowFields", () => {
  test("accepts declared fields of the right type and null clears", () => {
    const r = validateExtRowFields(decl(), {
      lane: "todo",
      points: 3,
      blocked: false,
      link: "https://example.com/x",
      owner: null,
    });
    expect(r.ok).toBe(true);
  });

  test("refuses unknown fields and wrong types", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ color: "red" }, 'cards has no field "color"'],
      [{ lane: "later" }, "lane must be one of todo, doing, done"],
      [{ points: "3" }, "points must be a finite number"],
      [{ points: Number.NaN }, "points must be a finite number"],
      [{ blocked: "yes" }, "blocked must be true or false"],
      [
        { link: "javascript:alert(1)" },
        "link must be an http(s) or mailto link",
      ],
      [{ owner: 4 }, "owner must be a string"],
      [{ constructor: "x" }, 'cards has no field "constructor"'],
    ];
    for (const [fields, error] of cases) {
      const r = validateExtRowFields(decl(), fields);
      expect(r.ok ? "" : r.error).toStartWith(error);
    }
    expect(validateExtRowFields(decl(), [1]).ok).toBe(false);
  });
});

describe("projectExtRowKeys", () => {
  test("maps the indexed fields in order to k1..k4 as strings", () => {
    expect(
      projectExtRowKeys(decl(), {
        owner: "ana",
        lane: "doing",
        points: 5,
        blocked: true,
        link: "https://x.y",
      }),
    ).toEqual({ k1: "doing", k2: "ana", k3: "5", k4: "true" });
  });

  test("leaves a slot empty for an absent or null field", () => {
    expect(projectExtRowKeys(decl(), { lane: "todo", owner: null })).toEqual({
      k1: "todo",
    });
  });

  test("is deterministic and ignores unindexed fields", () => {
    const fields = { link: "https://a.b", lane: "done" };
    expect(projectExtRowKeys(decl(), fields)).toEqual(
      projectExtRowKeys(decl(), { ...fields }),
    );
    expect(
      projectExtRowKeys({ ...decl(), index: undefined }, { lane: "done" }),
    ).toEqual({});
  });

  test("names the collection capability", () => {
    expect(extCollectionCapability("read", "cards")).toBe("read:ext.cards");
  });
});

describe("extCollectionForObjectKind", () => {
  test("projects a mod object kind to a workspace collection named by its prefix", () => {
    expect(
      extCollectionForObjectKind({
        prefix: "bug",
        fields: {
          severity: { type: "enum", options: ["p0", "p1"] },
          notes: { type: "markdown" },
          owner: { type: "person" },
          due: { type: "date" },
          points: { type: "number" },
          link: { type: "url" },
          open: { type: "bool" },
        },
      }),
    ).toEqual({
      ok: true,
      collection: {
        name: "bug",
        prefix: "bug",
        home: "workspace",
        fields: {
          severity: { type: "enum", options: ["p0", "p1"] },
          notes: { type: "string" },
          owner: { type: "string" },
          due: { type: "string" },
          points: { type: "number" },
          link: { type: "url" },
          open: { type: "bool" },
        },
      },
    });
  });

  test("refuses a kind whose prefix codecast reserves", () => {
    const result = extCollectionForObjectKind({ prefix: "pr" });
    expect(result.ok).toBe(false);
  });
});

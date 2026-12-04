import { describe, expect, test } from "bun:test";
import { makeFunctionReference } from "convex/server";
import { ACME_ANSWERS, createAcmeConvex } from "../src/convex-stub";
import { ACME_PARTS } from "../src/parts";
import { CURRENT_USER } from "../src/world";

const query = (name: string) => makeFunctionReference<"query">(name);

describe("createAcmeConvex", () => {
  test("answers a query the world knows and keeps the same value on every read", () => {
    const client = createAcmeConvex();
    const watch = client.watchQuery(query("users:getCurrentUser"), {});
    const first = watch.localQueryResult();
    expect(first).toMatchObject({ _id: CURRENT_USER(0)._id });
    expect(watch.localQueryResult()).toBe(first);
  });

  test("leaves a query the world does not know loading", () => {
    const client = createAcmeConvex();
    expect(
      client.watchQuery(query("nothing:here"), {}).localQueryResult(),
    ).toBeUndefined();
  });

  test("resolves an unknown mutation to null", async () => {
    const client = createAcmeConvex();
    expect(
      await client.mutation(
        makeFunctionReference<"mutation">("nothing:here"),
        {},
      ),
    ).toBeNull();
  });
});

describe("ACME_PARTS", () => {
  test("every part has a unique name", () => {
    const names = ACME_PARTS.map((p) => p.name);
    expect(new Set(names).size).toBe(names.length);
  });

  test("every part answer reaches the stub", () => {
    for (const part of ACME_PARTS)
      for (const name of Object.keys(part.answers ?? {}))
        expect(ACME_ANSWERS[name]).toBeDefined();
  });
});

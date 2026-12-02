import { describe, expect, test } from "bun:test";
import {
  grantAllows,
  hostGrantOf,
  objectCreateBody,
  objectUpdateBody,
} from "./ext-host-calls.js";

describe("object calls carry only the fields the local API names", () => {
  test("create drops team_id, api_token and archived from guest args", () => {
    expect(
      objectCreateBody({
        prefix: "bug",
        title: "T",
        status: "open",
        fields: { a: 1 },
        body: "b",
        team_id: "team_x",
        api_token: "stolen",
        archived: true,
        user_id: "u_other",
      }),
    ).toEqual({
      prefix: "bug",
      title: "T",
      status: "open",
      fields: { a: 1 },
      body: "b",
    });
  });

  test("update drops archived, team_id and api_token, and takes the prefix from a valid short id", () => {
    expect(
      objectUpdateBody({
        short_id: "bug-12",
        status: "done",
        archived: true,
        team_id: "team_x",
        api_token: "stolen",
      }),
    ).toEqual({
      prefix: "bug",
      body: { short_id: "bug-12", status: "done" },
    });
  });

  test("a malformed prefix, short id or field type is refused", () => {
    for (const prefix of ["ext.cards", "B", "bug-1", "", 7])
      expect(() => objectCreateBody({ prefix, title: "T" })).toThrow(
        "prefix must be 2 to 8 lowercase letters",
      );
    expect(() => objectCreateBody({ prefix: "bug" })).toThrow(
      "an object needs a title",
    );
    for (const short_id of ["bug", "bug-x", "team:x-1", "BUG-1", 12])
      expect(() => objectUpdateBody({ short_id })).toThrow(
        "short_id must look like <prefix>-<number>",
      );
    expect(() =>
      objectUpdateBody({ short_id: "bug-1", fields: ["a"] }),
    ).toThrow("fields must be an object");
    expect(() => objectUpdateBody({ short_id: "bug-1", title: 3 })).toThrow(
      "title must be a string",
    );
  });
});

describe("grantAllows agrees with the host on host.unrestricted", () => {
  const unrestricted = (owner: boolean) =>
    hostGrantOf({
      state: "granted",
      capabilities: ["host.unrestricted"],
      machine_id: "machine-a",
      granted_by_machine_owner: owner,
    });

  test("an unrestricted grant from someone other than the machine owner allows nothing", () => {
    expect(
      grantAllows(unrestricted(false), "m", "host.exec:sh", "machine-a"),
    ).toMatchObject({ allowed: false });
  });

  test("an unrestricted grant from the machine owner allows host calls on that machine only", () => {
    expect(
      grantAllows(unrestricted(true), "m", "host.exec:sh", "machine-a"),
    ).toEqual({ allowed: true });
    expect(
      grantAllows(unrestricted(true), "m", "host.exec:sh", "machine-b"),
    ).toMatchObject({ allowed: false });
  });
});

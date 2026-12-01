import { fixtureRows } from "../../test-helpers/rows.testkit";
import type { Id } from "../_generated/dataModel";
import { serverTest } from "../../test-helpers/database.testkit";
import { describe, expect, test } from "bun:test";
import { placeSignal } from "./signalPlacement";

const WS = "team:t1";
const [quality, matching, infrastructure] = await serverTest().run(
  async ({ db }) => {
    const rows = fixtureRows(db, "signal placement projects");
    const user = await rows.user();
    return Promise.all([
      rows.project(user, { title: "Agent Quality" }),
      rows.project(user, { title: "Matching" }),
      rows.project(user, { title: "Infrastructure" }),
    ]);
  },
);

type Finder = { source: string; single_purpose?: boolean };
const project = (
  id: Id<"projects">,
  title: string,
  finders: Finder[],
  isDefault?: boolean,
) => ({
  _id: id,
  title,
  workspace: WS,
  line_profile: {
    finders,
    ...(isDefault === undefined ? {} : { default: isDefault }),
  },
});

function ctxWith(projects: ReturnType<typeof project>[]) {
  return {
    db: {
      normalizeId: () => null,
      get: async (id: string) => projects.find((p) => p._id === id) ?? null,
      query: (table: string) => ({
        withIndex: () => ({
          collect: async () => (table === "projects" ? projects : []),
          first: async () => null,
          take: async () => (table === "projects" ? projects : []),
        }),
      }),
    },
  };
}

describe("placeSignal from a server filer (no repo profile)", () => {
  test("a source whose finder sits on the profile's default project files there, for Ground to place", async () => {
    const ctx = ctxWith([
      project(
        quality,
        "Agent Quality",
        [{ source: "sentry:union-sentry" }, { source: "sdk:union-errors" }],
        true,
      ),
      project(
        matching,
        "Matching",
        [{ source: "union.match", single_purpose: true }],
        false,
      ),
    ]);
    expect(
      await placeSignal(ctx, WS, { source: "sentry:union-sentry" }, {}),
    ).toEqual({ project_id: quality, placed: "default" });
  });

  test("the repo profile's default_project still wins over the published default", async () => {
    const ctx = ctxWith([
      project(quality, "Agent Quality", [{ source: "sdk:union-errors" }], true),
      project(infrastructure, "Infrastructure", [], false),
    ]);
    expect(
      await placeSignal(
        ctx,
        WS,
        { source: "sdk:union-errors" },
        { default_project: "Infrastructure" },
      ),
    ).toEqual({ project_id: infrastructure, placed: "default" });
  });

  test("a single-purpose source settles its own project", async () => {
    const ctx = ctxWith([
      project(quality, "Agent Quality", [], true),
      project(
        matching,
        "Matching",
        [{ source: "union.match", single_purpose: true }],
        false,
      ),
    ]);
    expect(await placeSignal(ctx, WS, { source: "union.match" }, {})).toEqual({
      project_id: matching,
      placed: "source",
    });
  });

  test("a source no profile publishes files in no project", async () => {
    const ctx = ctxWith([
      project(quality, "Agent Quality", [{ source: "sdk:union-errors" }], true),
    ]);
    expect(await placeSignal(ctx, WS, { source: "sentry:other" }, {})).toEqual({
      project_id: null,
      placed: "none",
    });
  });
});

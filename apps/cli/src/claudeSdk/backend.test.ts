import { imagesFromTags } from "./backend-input.js";
// The daemon's side of the SDK backend, with real host processes running the
// real SDK against the replaying fake claude (testing/fakeClaude.ts).

import { afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { ClaudeSdkBackend, type ClaudeSdkBackendDeps } from "./backend.js";
import { fakeWorld, type FakeWorld } from "./testing/harness.js";
import type {
  SdkActivity,
  SdkPermissionAnswer,
  SdkPermissionRequest,
} from "./protocol.js";

const castArgv = [
  process.execPath,
  path.join(import.meta.dir, "..", "main.ts"),
];
const worlds: FakeWorld[] = [];
const backends: ClaudeSdkBackend[] = [];
afterEach(async () => {
  for (const b of backends.splice(0))
    for (const c of b.conversations()) await b.stop(c, { forget: true });
  for (const w of worlds.splice(0)) w.cleanup();
});

// `answer` returning null is a person who has not answered yet: the card stays open.
function makeBackend(
  world: FakeWorld,
  answer: (r: SdkPermissionRequest) => SdkPermissionAnswer | null = () => null,
  over: Partial<ClaudeSdkBackendDeps> = {},
  castArgvOverride?: string[],
) {
  const activity: SdkActivity[] = [];
  const permissions: SdkPermissionRequest[] = [];
  const stopped: string[] = [];
  const cards: string[] = [];
  const deps: ClaudeSdkBackendDeps = {
    log: (l) => {
      if (process.env.DEBUG_SDK) console.log(`[dbg] ${l}`);
    },
    castArgv: () => castArgvOverride ?? castArgv,
    shellPrefix: () => "",
    activity: (_c, _s, a) => activity.push(a),
    permission: async (_c, _s, request, _settled, opened) => {
      permissions.push(request);
      if (!request.cardId) {
        opened(`card-${permissions.length}`);
        cards.push(`card-${permissions.length}`);
      }
      const a = answer(request);
      return a ?? new Promise<SdkPermissionAnswer | null>(() => {});
    },
    turnError: () => {},
    stopped: (_c, _s, why) => stopped.push(why),
    tooOld: () => {},
    sessionChanged: () => {},
    resumed: () => {},
    mayResume: async () => true,
    resumeAccount: async (_c, saved) => saved,
    resumeModelEffort: () => ({ model: [], effort: [] }),
    transcriptExists: () => true,
  };
  Object.assign(deps, over);
  const backend = new ClaudeSdkBackend(deps, world.hostDir, {
    noLaunchd: true,
    startTimeoutMs: castArgvOverride ? 3_000 : 240_000,
    initTimeoutMs: world.dir.includes("hang") ? 5_000 : 240_000,
  });
  backends.push(backend);
  return { backend, activity, permissions, stopped, cards };
}

const T = 600_000;

describe("ClaudeSdkBackend", () => {
  test(
    "a Claude that never finishes starting fails the start, and its host is stopped",
    async () => {
      const world = fakeWorld(["hang"], {}, "hang");
      worlds.push(world);
      const b = makeBackend(world);
      await expect(b.backend.start("conv1", world.spec())).rejects.toThrow(
        /did not finish starting/,
      );
      expect(b.backend.owns("conv1")).toBe(false);
      const { spawnSync } = await import("node:child_process");
      expect(
        spawnSync("/usr/bin/pgrep", ["-f", `_claude-sdk-host ${world.hostDir}`])
          .status,
      ).toBe(1);
    },
    T,
  );

  test(
    "a start whose host never comes up leaves no binding behind",
    async () => {
      const world = fakeWorld(["text"]);
      worlds.push(world);
      const b = makeBackend(world, undefined, {}, ["/usr/bin/false"]);
      await expect(b.backend.start("conv1", world.spec())).rejects.toThrow();
      expect(b.backend.owns("conv1")).toBe(false);
    },
    T,
  );
});

test("imagesFromTags reads each tagged image, skipping unknown types", () => {
  const files: Record<string, string> = {
    "/tmp/a.png": "png-bytes",
    "/tmp/b.txt": "x",
  };
  const images = imagesFromTags(
    "look [Image /tmp/a.png] and [Image /tmp/b.txt]",
    (p) => Buffer.from(files[p]),
  );
  expect(images).toEqual([
    {
      mediaType: "image/png",
      data: Buffer.from("png-bytes").toString("base64"),
    },
  ]);
  // A photo too big for the API rides its tag alone; Claude reads it from the path.
  expect(
    imagesFromTags("[Image /tmp/big.jpg]", () => Buffer.alloc(4_000_000)),
  ).toEqual([]);
});

test("a resume's model and effort replace the start's, and an empty answer keeps them", async () => {
  const { withFlags } = await import("./backend-input.js");
  const args = [
    "--permission-mode",
    "default",
    "--model",
    "sonnet",
    "--effort=low",
  ];
  expect(
    withFlags(withFlags(args, "--model", ["--model", "opus"]), "--effort", [
      "--effort",
      "high",
    ]),
  ).toEqual([
    "--permission-mode",
    "default",
    "--model",
    "opus",
    "--effort",
    "high",
  ]);
  expect(withFlags(args, "--model", [])).toEqual(args);
});

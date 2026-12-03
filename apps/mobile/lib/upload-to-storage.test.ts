import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ConvexReactClient } from "convex/react";
import { uploadUriToStorage } from "./uploadToStorage";

type UploadStep = number | "throw" | "empty-json" | "null-json" | "bad-json";

const LOCAL_URI = "file:///tmp/photo.jpg";
const realFetch = globalThis.fetch;

let mints = 0;
let localReads = 0;
let posts: { url: string; contentType: string | null }[] = [];
let localStatus: number | "throw" = 200;
let steps: UploadStep[] = [];

const convex = {
  mutation: async () => {
    mints++;
    return `https://upload.test/${mints}`;
  },
} as unknown as ConvexReactClient;

function installFetch() {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === LOCAL_URI) {
      localReads++;
      if (localStatus === "throw") throw new Error("no such file");
      return new Response(new Blob(["bytes"]), { status: localStatus });
    }
    const headers = new Headers(init?.headers);
    posts.push({ url, contentType: headers.get("Content-Type") });
    const step = steps[posts.length - 1] ?? 500;
    if (step === "throw") throw new TypeError("network down");
    if (step === "empty-json") {
      return new Response(JSON.stringify({}), { status: 200 });
    }
    if (step === "null-json") {
      return new Response("null", { status: 200 });
    }
    if (step === "bad-json") {
      return new Response("{broken", { status: 200 });
    }
    if (step === 200) {
      return new Response(
        JSON.stringify({ storageId: `sid-${posts.length}` }),
        {
          status: 200,
        },
      );
    }
    return new Response("nope", { status: step });
  }) as typeof fetch;
}

const fast = { attempts: 3, backoffMs: 0 };

beforeEach(() => {
  mints = 0;
  localReads = 0;
  posts = [];
  localStatus = 200;
  steps = [];
  installFetch();
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("uploadUriToStorage", () => {
  test("returns the storage id on the first attempt", async () => {
    steps = [200];
    const id = await uploadUriToStorage(convex, LOCAL_URI, "image/jpeg", fast);
    expect(id).toBe("sid-1");
    expect(mints).toBe(1);
    expect(localReads).toBe(1);
    expect(posts).toEqual([
      { url: "https://upload.test/1", contentType: "image/jpeg" },
    ]);
  });

  for (const status of [500, 503, 408, 429]) {
    test(`retries after a ${status} with a fresh upload url`, async () => {
      steps = [status, 200];
      const id = await uploadUriToStorage(convex, LOCAL_URI, "audio/m4a", fast);
      expect(id).toBe("sid-2");
      expect(mints).toBe(2);
      expect(localReads).toBe(1);
      expect(posts.map((p) => p.url)).toEqual([
        "https://upload.test/1",
        "https://upload.test/2",
      ]);
    });
  }

  test("retries after a network error", async () => {
    steps = ["throw", "throw", 200];
    const id = await uploadUriToStorage(convex, LOCAL_URI, "image/png", fast);
    expect(id).toBe("sid-3");
    expect(mints).toBe(3);
    expect(localReads).toBe(1);
  });

  for (const status of [400, 403, 413]) {
    test(`stops after a ${status}`, async () => {
      steps = [status, 200];
      const id = await uploadUriToStorage(convex, LOCAL_URI, "image/png", fast);
      expect(id).toBeNull();
      expect(mints).toBe(1);
      expect(posts).toHaveLength(1);
    });
  }

  test("returns null when every attempt fails", async () => {
    steps = [500, "throw", 503, 200];
    const id = await uploadUriToStorage(convex, LOCAL_URI, "image/png", fast);
    expect(id).toBeNull();
    expect(mints).toBe(3);
    expect(posts).toHaveLength(3);
  });

  test("makes three attempts when no options are given", async () => {
    steps = [500, 500, 200];
    const started = Date.now();
    const id = await uploadUriToStorage(convex, LOCAL_URI, "image/png");
    expect(id).toBe("sid-3");
    expect(mints).toBe(3);
    expect(Date.now() - started).toBeGreaterThanOrEqual(2900);
  }, 10_000);

  test("returns null without a mint when the local file cannot be read", async () => {
    localStatus = "throw";
    const id = await uploadUriToStorage(convex, LOCAL_URI, "image/png", fast);
    expect(id).toBeNull();
    expect(localReads).toBe(1);
    expect(mints).toBe(0);
    expect(posts).toHaveLength(0);
  });

  test("returns null without a mint when the local fetch returns a non-ok status", async () => {
    localStatus = 404;
    const id = await uploadUriToStorage(convex, LOCAL_URI, "image/png", fast);
    expect(id).toBeNull();
    expect(localReads).toBe(1);
    expect(mints).toBe(0);
    expect(posts).toHaveLength(0);
  });

  test("returns null immediately without reads when attempts is zero or NaN", async () => {
    expect(
      await uploadUriToStorage(convex, LOCAL_URI, "image/png", {
        attempts: 0,
        backoffMs: 0,
      }),
    ).toBeNull();
    expect(
      await uploadUriToStorage(convex, LOCAL_URI, "image/png", {
        attempts: Number.NaN,
        backoffMs: 0,
      }),
    ).toBeNull();
    expect(localReads).toBe(0);
    expect(mints).toBe(0);
    expect(posts).toHaveLength(0);
  });

  test("makes a single attempt without retrying when attempts is one", async () => {
    steps = [500, 200];
    const id = await uploadUriToStorage(convex, LOCAL_URI, "image/png", {
      attempts: 1,
      backoffMs: 0,
    });
    expect(id).toBeNull();
    expect(mints).toBe(1);
    expect(posts).toHaveLength(1);
  });

  test("returns null without retrying when a 200 response has no storageId or null json", async () => {
    steps = ["empty-json", 200];
    expect(
      await uploadUriToStorage(convex, LOCAL_URI, "image/png", fast),
    ).toBeNull();
    expect(mints).toBe(1);

    mints = 0;
    posts = [];
    steps = ["null-json", 200];
    expect(
      await uploadUriToStorage(convex, LOCAL_URI, "image/png", fast),
    ).toBeNull();
    expect(mints).toBe(1);
  });

  test("does not throw and returns null when 200 response json is malformed", async () => {
    steps = ["bad-json", "bad-json", "bad-json"];
    const id = await uploadUriToStorage(convex, LOCAL_URI, "image/png", fast);
    expect(id).toBeNull();
    expect(mints).toBe(3);
  });
});

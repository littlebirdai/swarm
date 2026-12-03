import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  UPLOAD_ATTEMPTS,
  isRetryableUploadStatus,
  uploadToStorage,
} from "../src/upload-to-storage";

type Step =
  | number
  | "throw"
  | "empty-json"
  | "null-json"
  | "bad-json"
  | "number-id"
  | "empty-id";

const realFetch = globalThis.fetch;
const realSetTimeout = globalThis.setTimeout;

let mints = 0;
let mintFailures = 0;
let timers: number[] = [];
let posts: { url: string; contentType: string | null; body: unknown }[] = [];
let steps: Step[] = [];

const source = { body: new Blob(["bytes"]), contentType: "image/png" };
const fast = { attempts: 3, backoffMs: 0 };

async function mintUrl(): Promise<string> {
  mints++;
  if (mintFailures > 0) {
    mintFailures--;
    throw new Error("mint refused");
  }
  return `https://upload.test/${mints}`;
}

beforeEach(() => {
  mints = 0;
  mintFailures = 0;
  timers = [];
  posts = [];
  steps = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    posts.push({
      url: String(input),
      contentType: new Headers(init?.headers).get("Content-Type"),
      body: init?.body,
    });
    const step = steps[posts.length - 1] ?? 500;
    if (step === "throw") throw new TypeError("network down");
    if (step === "empty-json") return new Response("{}", { status: 200 });
    if (step === "null-json") return new Response("null", { status: 200 });
    if (step === "bad-json") return new Response("{broken", { status: 200 });
    if (step === "number-id")
      return new Response(JSON.stringify({ storageId: 7 }), { status: 200 });
    if (step === "empty-id")
      return new Response(JSON.stringify({ storageId: "" }), { status: 200 });
    if (step === 200)
      return new Response(
        JSON.stringify({ storageId: `sid-${posts.length}` }),
        {
          status: 200,
        },
      );
    return new Response("nope", { status: step });
  }) as typeof fetch;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    timers.push(ms ?? 0);
    return realSetTimeout(fn, 0);
  }) as typeof setTimeout;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.setTimeout = realSetTimeout;
});

describe("isRetryableUploadStatus", () => {
  test("retries server errors, timeouts and rate limits only", () => {
    for (const status of [500, 502, 503, 504, 408, 429])
      expect(isRetryableUploadStatus(status)).toBe(true);
    for (const status of [400, 401, 403, 404, 413, 415])
      expect(isRetryableUploadStatus(status)).toBe(false);
  });
});

describe("uploadToStorage", () => {
  test("posts the bytes with their content type and returns the storage id", async () => {
    steps = [200];
    expect(await uploadToStorage(mintUrl, source, fast)).toBe("sid-1");
    expect(posts).toEqual([
      {
        url: "https://upload.test/1",
        contentType: "image/png",
        body: source.body,
      },
    ]);
  });

  test("mints a fresh url for each retry after a retryable status", async () => {
    steps = [503, 429, 200];
    expect(await uploadToStorage(mintUrl, source, fast)).toBe("sid-3");
    expect(posts.map((p) => p.url)).toEqual([
      "https://upload.test/1",
      "https://upload.test/2",
      "https://upload.test/3",
    ]);
  });

  test("retries after a network error and after a failed mint", async () => {
    mintFailures = 1;
    steps = ["throw", 200];
    expect(await uploadToStorage(mintUrl, source, fast)).toBe("sid-2");
    expect(mints).toBe(3);
  });

  test("stops at once after a refusal", async () => {
    steps = [413, 200];
    expect(await uploadToStorage(mintUrl, source, fast)).toBeNull();
    expect(mints).toBe(1);
  });

  test("gives up after the last attempt", async () => {
    steps = [500, 500, 500, 200];
    expect(await uploadToStorage(mintUrl, source, fast)).toBeNull();
    expect(posts).toHaveLength(3);
  });

  test("makes the default number of attempts with a growing backoff", async () => {
    steps = [500, 500, 500];
    expect(await uploadToStorage(mintUrl, source)).toBeNull();
    expect(mints).toBe(UPLOAD_ATTEMPTS);
    expect(timers).toEqual([1000, 2000]);
  });

  test("schedules no timer when the backoff is zero", async () => {
    steps = [500, 500, 200];
    expect(await uploadToStorage(mintUrl, source, fast)).toBe("sid-3");
    expect(timers).toEqual([]);
  });

  test("does nothing when attempts is zero, negative or NaN", async () => {
    for (const attempts of [0, -1, Number.NaN])
      expect(await uploadToStorage(mintUrl, source, { attempts })).toBeNull();
    expect(mints).toBe(0);
    expect(posts).toHaveLength(0);
  });

  test("returns null without retry when a 200 carries no non-empty string storage id", async () => {
    for (const step of [
      "empty-json",
      "null-json",
      "number-id",
      "empty-id",
    ] as const) {
      mints = 0;
      posts = [];
      steps = [step, 200];
      expect(await uploadToStorage(mintUrl, source, fast)).toBeNull();
      expect(mints).toBe(1);
    }
  });

  test("retries a 200 whose body is not json, and never throws", async () => {
    steps = ["bad-json", "bad-json", "bad-json"];
    expect(await uploadToStorage(mintUrl, source, fast)).toBeNull();
    expect(mints).toBe(3);
  });
});

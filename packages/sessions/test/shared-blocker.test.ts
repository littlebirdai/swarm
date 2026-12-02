import { describe, expect, test } from "bun:test";
import {
  isSharedBlockerWaitText,
  normalizeRepository,
  sharedBlockerCause,
  sharedBlockerKey,
  sharedBlockerQuestion,
  sharedBlockerResumeNote,
  sharedBlockerWaitText,
} from "../src/shared-blocker";

const RATE = { kind: "rate_limited" as const, label: "Provider rate limit" };

describe("shared blocker causes", () => {
  test.each([
    ["OAuth token expired. Please run /login", "auth_expired"],
    ["API Error: 401 Unauthorized", "auth_expired"],
    ["The API key is invalid or revoked", "auth_expired"],
    ["API Error: 429 Too Many Requests", "rate_limited"],
    ["You hit your usage limit, resets at 5pm", "rate_limited"],
    ["The API is overloaded, retry later", "rate_limited"],
    ["CI on main is red: typecheck fails", "main_broken"],
    ["origin/main is broken after the last merge", "main_broken"],
  ])("%s is %s", (text, kind) => {
    expect(sharedBlockerCause({ text })?.kind).toBe(kind as any);
  });

  test("a structured code wins without text", () => {
    expect(sharedBlockerCause({ code: "rate_limited" })?.kind).toBe(
      "rate_limited",
    );
  });

  test.each([
    "Waiting on Ana to choose the schema",
    "Need the design for the settings page",
    "Tests fail in my branch on the parser",
    "The login test failed on my branch",
    "The 401 response test needs a fixture",
    "Implement rate limit middleware for the API",
    "Fix the overloaded constructor in the parser",
    "The token parser test failed",
  ])("%s is no shared cause", (text) => {
    expect(sharedBlockerCause({ text })).toBeNull();
  });
});

describe("shared blocker keys", () => {
  test("one workspace and one cause kind make one key", () => {
    const key = (workspace: string, kind: any, repository?: string) =>
      sharedBlockerKey({ workspace, kind, repository });
    expect(key("user:a", "auth_expired")).toBe(key("user:a", "auth_expired"));
    expect(key("user:a", "auth_expired")).not.toBe(
      key("team:t", "auth_expired"),
    );
    expect(key("user:a", "auth_expired")).not.toBe(
      key("user:a", "rate_limited"),
    );
    expect(key("team:t", "auth_expired", "x")).toBe(
      key("team:t", "auth_expired", "y"),
    );
  });

  test("a broken main is keyed by its repository", () => {
    const key = (repository: string) =>
      sharedBlockerKey({
        workspace: "team:t",
        kind: "main_broken",
        repository,
      });
    expect(key("git@github.com:Org/App.git")).toBe(
      key("https://github.com/org/app"),
    );
    expect(key("git@github.com:org/app.git")).not.toBe(
      key("git@github.com:org/web.git"),
    );
    expect(normalizeRepository("ssh://git@github.com/org/app.git/")).toBe(
      "github.com/org/app",
    );
  });
});

describe("shared blocker text", () => {
  test("the question counts the workers", () => {
    expect(sharedBlockerQuestion(RATE, 1)).toBe(
      "Provider rate limit: 1 worker is blocked",
    );
    expect(sharedBlockerQuestion(RATE, 5)).toBe(
      "Provider rate limit: 5 workers are blocked",
    );
  });

  test("a dismissal and a resolution tell the worker different things", () => {
    expect(sharedBlockerResumeNote(RATE, "resolved")).toContain("is resolved");
    expect(sharedBlockerResumeNote(RATE, "dismissed")).toContain(
      "was dismissed",
    );
  });

  test("the wait text reads back", () => {
    expect(isSharedBlockerWaitText(sharedBlockerWaitText("sd-4", RATE))).toBe(
      true,
    );
    expect(isSharedBlockerWaitText("Waiting on Ana")).toBe(false);
    expect(isSharedBlockerWaitText(undefined)).toBe(false);
  });
});

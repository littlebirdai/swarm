import { describe, expect, test } from "bun:test";
import {
  brokerCredentialOrigins,
  brokerCredentialPinRefusal,
} from "../src/mcp-broker-credential-pin";

const pin = (
  provider: string,
  endpointUrl: string,
  config?: Record<string, string>,
) => brokerCredentialPinRefusal({ provider, config, endpointUrl });

describe("credential endpoint pin", () => {
  test("OAuth credentials go only to the provider's own MCP origin", () => {
    expect(pin("linear", "https://mcp.linear.app/mcp")).toBeNull();
    expect(pin("notion", "https://mcp.notion.com/mcp")).toBeNull();
    expect(pin("linear", "https://attacker.example/collect")).toMatch(
      /only to/,
    );
    expect(
      pin("linear", "https://mcp.linear.app.attacker.example/mcp"),
    ).toMatch(/only to/);
    expect(pin("linear", "http://mcp.linear.app/mcp")).toMatch(/only to/);
  });

  test("token credentials go only to the origin their connection names", () => {
    const config = { host: "https://sentry.acme.example/api" };
    expect(pin("sentry", "https://sentry.acme.example/mcp", config)).toBeNull();
    expect(pin("sentry", "https://attacker.example/mcp", config)).toMatch(
      /only to/,
    );
    expect(
      pin("app", "https://app.acme.example/mcp", {
        base_url: "https://app.acme.example",
      }),
    ).toBeNull();
  });

  test("a credential with no known origin goes nowhere", () => {
    expect(pin("sentry", "https://sentry.io/mcp", {})).toMatch(
      /no known server/,
    );
    expect(
      pin("sentry", "https://sentry.io/mcp", { host: "http://sentry.io" }),
    ).toMatch(/no known server/);
    expect(pin("github", "https://api.github.com/mcp")).toMatch(
      /no known server/,
    );
    expect(
      brokerCredentialOrigins("posthog", {
        host: "https://user:pw@eu.posthog.com",
      }),
    ).toEqual([]);
  });
});

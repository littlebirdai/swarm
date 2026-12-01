import { createInterface } from "node:readline";

type Frame = {
  id?: string | number;
  method?: string;
  params?: { protocolVersion?: string; name?: string };
  result?: { action?: string; content?: { color?: string } };
};

const codex = process.argv[2] === "codex";
const lines = createInterface({ input: process.stdin });
const send = (frame: object) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
let callId: Frame["id"];

lines.on("line", (line) => {
  const frame = JSON.parse(line) as Frame;
  if (frame.method === "initialize") {
    send({
      id: frame.id,
      result: {
        protocolVersion: frame.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "approval-fixture", version: "1.0.0" },
      },
    });
  } else if (frame.method === "tools/list") {
    send({
      id: frame.id,
      result: {
        tools: (codex
          ? ["read", "write", "choose", "confirm_url"]
          : ["choose"]
        ).map((name) => ({
          name,
          description: "Call the local approval fixture",
          inputSchema: { type: "object", properties: {} },
          ...((name === "read" ||
            name === "choose" ||
            name === "confirm_url") && {
            annotations: { readOnlyHint: true },
          }),
        })),
      },
    });
  } else if (frame.method === "tools/call") {
    const name = frame.params?.name;
    if (name === "read" || name === "write") {
      send({
        id: frame.id,
        result: {
          content: [{ type: "text", text: `Fixture tool ran: ${name}` }],
        },
      });
      return;
    }
    callId = frame.id;
    const requestedSchema = {
      type: "object",
      properties: { color: { type: "string" } },
      required: ["color"],
    };
    send({
      id: "fixture-elicitation",
      method: "elicitation/create",
      params:
        name === "confirm_url"
          ? {
              mode: "url",
              message: "Confirm URL",
              url: "https://example.test/fixture",
              elicitationId: "offline-fixture",
            }
          : { mode: "form", message: "Which color?", requestedSchema },
    });
  } else if (frame.id === "fixture-elicitation" && callId !== undefined) {
    send({
      id: callId,
      result: {
        content: [
          {
            type: "text",
            text: `Fixture ${frame.result?.action}: ${frame.result?.content?.color}`,
          },
        ],
      },
    });
  }
});

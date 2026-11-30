import { createInterface } from "node:readline";

type Frame = {
  id?: string | number;
  method?: string;
  params?: { protocolVersion?: string };
  result?: { action?: string; content?: { color?: string } };
};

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
        tools: [
          {
            name: "choose",
            description: "Ask the fixture to pick a color",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      },
    });
  } else if (frame.method === "tools/call") {
    callId = frame.id;
    send({
      id: "fixture-elicitation",
      method: "elicitation/create",
      params: {
        mode: "form",
        message: "Which color?",
        requestedSchema: {
          type: "object",
          properties: { color: { type: "string" } },
          required: ["color"],
        },
      },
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

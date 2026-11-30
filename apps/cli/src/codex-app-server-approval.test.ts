import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getFunctionName, type FunctionReference } from "convex/server";
import { CodexAppServer } from "./codex-app-server";
import { sharedCodexApproval } from "./execution/shared-codex-approval";
import type { SyncService } from "./syncService";
import { pollUntil } from "./test-helpers/pollUntil";
import { strictStub } from "./test-helpers/strictStub";

test("routes approvals from a child announced only by receiverThreadIds and denies unknown threads", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "codex-child-approval-"));
  const previousHome = process.env.HOME;
  let decisions = 0;
  const sync = strictStub<SyncService>("approval sync", {
    getApiToken: () => "test-token",
    getClient: () =>
      strictStub("approval API", {
        query: async () => ({ multi_agent: true, mcp_enabled: [] }),
        mutation: async (endpoint: FunctionReference<"mutation">) => {
          switch (getFunctionName(endpoint)) {
            case "approvalDecisions:registerRun":
              return {
                status: "registered",
                conversation_id: "conversation",
                run_id: "run",
              };
            case "approvalDecisions:decide":
              decisions++;
              return { outcome: "allow" };
            case "approvalDecisions:endRun":
              return true;
            default:
              throw new Error(
                `Unexpected mutation: ${getFunctionName(endpoint)}`,
              );
          }
        },
      }) as unknown as ReturnType<SyncService["getClient"]>,
  });
  let approval: Awaited<ReturnType<typeof sharedCodexApproval>> | undefined;
  try {
    process.env.HOME = cwd;
    fs.mkdirSync(path.join(cwd, ".codex"));
    fs.writeFileSync(
      path.join(cwd, ".codex", "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: "test-key" }),
    );
    approval = await sharedCodexApproval(sync, (threadId) =>
      threadId === "root"
        ? { threadId, conversationId: "conversation" }
        : undefined,
    );
    const server = new CodexAppServer({
      log: () => {},
      approval: approval.policy,
    });
    const wire = server as unknown as {
      sendRequest(method: string): Promise<object>;
      handleLine(line: string): void;
      writeMessage(message: { id: number }): void;
    };
    const turn = { id: "root-turn", items: [], status: "inProgress" };
    wire.sendRequest = async (method) => {
      switch (method) {
        case "hooks/list":
          return {
            data: [
              {
                cwd,
                errors: [],
                hooks: [
                  {
                    key: "/<session-flags>/config.toml:pre_tool_use:0:0",
                    eventName: "preToolUse",
                    sourcePath: "/<session-flags>/config.toml",
                    trustStatus: "trusted",
                    enabled: true,
                  },
                ],
              },
            ],
          };
        case "thread/start":
          return { thread: { id: "root" }, model: "test" };
        case "turn/start":
          return { turn };
        default:
          throw new Error(`Unexpected request: ${method}`);
      }
    };
    const received = (message: object) =>
      wire.handleLine(JSON.stringify(message));
    await server.threadStart({ cwd });
    await server.turnStart({
      threadId: "root",
      input: [{ type: "text", text: "hello" }],
    });
    received({ method: "turn/started", params: { threadId: "root", turn } });
    received({
      method: "item/completed",
      params: {
        threadId: "root",
        turnId: turn.id,
        item: {
          type: "collabAgentToolCall",
          id: "spawn",
          receiverThreadIds: ["child"],
        },
      },
    });
    const responses = new Map<number, object>();
    wire.writeMessage = (message) => responses.set(message.id, message);
    for (const [id, threadId] of [
      [1, "child"],
      [2, "unknown"],
    ] as const) {
      received({
        id,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId,
          turnId: "child-turn",
          itemId: "cmd",
          command: "git status",
        },
      });
    }
    await pollUntil(() => responses.size === 2, "Codex approval responses");
    expect(responses.get(1)).toMatchObject({
      result: { decision: "accept" },
    });
    expect(responses.get(2)).toMatchObject({
      result: { decision: "decline" },
    });
    expect(decisions).toBe(1);
  } finally {
    await approval?.endAll();
    approval?.close();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

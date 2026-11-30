import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { makeFunctionReference } from "convex/server";
import {
  startLocalE2eStack,
  waitUntil,
  type LocalE2eStack,
} from "./local-stack.ts";

const RUN_LOCAL_E2E = process.env.CODECAST_RUN_LOCAL_E2E === "1";

const listDevices = makeFunctionReference<
  "query",
  Record<string, never>,
  Array<{ device_id: string; online?: boolean }>
>("devices:listDevices");

const startSession = makeFunctionReference<
  "mutation",
  { agent_type: "claude"; project_path?: string; prompt?: string },
  { command_id: string | null; conversation_id: string }
>("users:startSession");

const getExecutionAuthority = makeFunctionReference<
  "query",
  { conversation_id: string; api_token: string },
  {
    head?: {
      execution_mode?: string;
      active_epoch?: number;
      owner_device_id?: string;
    };
    bindings?: Array<{
      epoch?: number;
      state?: string;
      runtime_family?: string;
      owner_device_id?: string;
    }>;
  } | null
>("executionBindings:getExecutionAuthority");

const getAllMessages = makeFunctionReference<
  "query",
  { conversation_id: string; limit?: number },
  {
    messages: Array<{
      role?: string;
      type?: string;
      content?: unknown;
    }>;
  } | null
>("conversationMessages:getAllMessages");

const sendMessageV2 = makeFunctionReference<
  "mutation",
  {
    command_id: string;
    conversation_id: string;
    content: string;
    client_id: string;
  },
  { status: string; code?: string; message?: string }
>("pendingMessages:sendMessageV2");

const getFencedPromptFeed = makeFunctionReference<
  "query",
  { conversation_id: string },
  {
    prompts: Array<{
      run: number;
      turn_id: string;
      prompt_id: string;
      lease_id?: string;
      questions?: Array<{ id: string }>;
    }>;
  }
>("permissions:getFencedPromptFeed");

const answerPrompt = makeFunctionReference<
  "mutation",
  {
    conversation_id: string;
    run: number;
    turn_id: string;
    prompt_id: string;
    lease_id: string;
    answer:
      | null
      | string
      | { behavior: "allow" | "deny" }
      | { option_id: string }
      | { answers: Record<string, { answers: string[] }> };
  },
  unknown
>("permissions:answerPrompt");

const killSession = makeFunctionReference<
  "mutation",
  { conversation_id: string; mark_completed?: boolean },
  unknown
>("sessionRestart:killSession");

const sendEscapeToSession = makeFunctionReference<
  "mutation",
  { conversation_id: string; pressed_at?: number; request_id?: string },
  unknown
>("sessionRestart:sendEscapeToSession");

const sessionCommandResults = makeFunctionReference<
  "query",
  { request_ids?: string[] },
  Array<{
    _id: string;
    executed_at: number | null;
    result: string | null;
    error: string | null;
  }>
>("sessionCommands:results");

function readJsonLines(filePath: string): Array<Record<string, unknown>> {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === "object" && "text" in part
          ? String((part as { text?: unknown }).text ?? "")
          : "",
      )
      .join("");
  }
  return "";
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const describeE2e = RUN_LOCAL_E2E ? describe : describe.skip;

describeE2e("local end-to-end core journeys", () => {
  let stack: LocalE2eStack;
  let conversationId = "";

  beforeAll(async () => {
    stack = await startLocalE2eStack();
  }, 90_000);

  afterAll(async () => {
    if (stack) {
      await stack.stop();
    }
  }, 30_000);

  test("the machine is online", async () => {
    const device = await waitUntil(
      async () => {
        const devices = await stack.client.query(listDevices, {});
        return devices.find(
          (row) => row.device_id === stack.deviceId && row.online === true,
        );
      },
      { timeoutMs: 25_000, label: "isolated daemon to register online" },
    );
    expect(device.device_id).toBe(stack.deviceId);
    expect(device.online).toBe(true);
  });

  test("starting an owned Claude session enrolls it on the fenced path and its transcript arrives", async () => {
    const started = await stack.client.mutation(startSession, {
      agent_type: "claude",
      project_path: stack.workspaceDir,
    });
    expect(started.command_id).toBeNull();
    expect(started.conversation_id).toBeTruthy();
    conversationId = started.conversation_id;

    const readyBinding = await waitUntil(
      async () => {
        const result = await stack.client.query(getExecutionAuthority, {
          conversation_id: conversationId,
          api_token: stack.apiToken,
        });
        return (
          result?.bindings?.find((binding) => binding.state === "ready") ?? null
        );
      },
      { timeoutMs: 25_000, label: "fenced execution binding to reach ready" },
    );
    expect(readyBinding.owner_device_id).toBe(stack.deviceId);

    const greeting = `hello-fenced-${randomUUID().slice(0, 8)}`;
    const clientId = randomUUID();
    const sent = await stack.client.mutation(sendMessageV2, {
      command_id: clientId,
      client_id: clientId,
      conversation_id: conversationId,
      content: greeting,
    });
    expect(sent.status).not.toBe("rejected");

    const transcript = await waitUntil(
      async () => {
        const page = await stack.client.query(getAllMessages, {
          conversation_id: conversationId,
          limit: 50,
        });
        const messages = page?.messages ?? [];
        const hasEcho = messages.some((msg) =>
          messageText(msg.content).includes(`echo: ${greeting}`),
        );
        return hasEcho ? messages : null;
      },
      { timeoutMs: 25_000, label: "fenced Claude transcript echo" },
    );
    expect(
      transcript.some((msg) =>
        messageText(msg.content).includes(`echo: ${greeting}`),
      ),
    ).toBe(true);
  });

  test("a message is delivered exactly once and a resend with the same client id deduplicates", async () => {
    expect(conversationId).toBeTruthy();
    const payload = `dedup-check-${randomUUID().slice(0, 8)}`;
    const clientId = randomUUID();

    const first = await stack.client.mutation(sendMessageV2, {
      command_id: clientId,
      client_id: clientId,
      conversation_id: conversationId,
      content: payload,
    });
    const second = await stack.client.mutation(sendMessageV2, {
      command_id: clientId,
      client_id: clientId,
      conversation_id: conversationId,
      content: payload,
    });
    expect(first.status).not.toBe("rejected");
    expect(second.status).not.toBe("rejected");

    const writesPath = join(stack.fakeClaudeDir, "writes");
    await waitUntil(
      async () => {
        const writes = readJsonLines(writesPath);
        const matches = writes.filter(
          (frame) =>
            typeof frame.message === "object" &&
            frame.message !== null &&
            (frame.message as { content?: unknown }).content === payload,
        );
        return matches.length > 0 ? matches : null;
      },
      { timeoutMs: 20_000, label: "fake Claude to receive deduplicated write" },
    );

    await Bun.sleep(1_500);
    const writes = readJsonLines(writesPath).filter(
      (frame) =>
        typeof frame.message === "object" &&
        frame.message !== null &&
        (frame.message as { content?: unknown }).content === payload,
    );
    expect(writes.length).toBe(1);
  });

  test.failing(
    "a prompt answer reaches the agent (known failure: daemon does not poll /edge/v1/commands.next yet)",
    async () => {
      expect(conversationId).toBeTruthy();
      const question = `Pick a color ${randomUUID().slice(0, 8)}`;
      const clientId = randomUUID();
      await stack.client.mutation(sendMessageV2, {
        command_id: clientId,
        client_id: clientId,
        conversation_id: conversationId,
        content: `ask:${question}`,
      });

      const prompt = await waitUntil(
        async () => {
          const feed = await stack.client.query(getFencedPromptFeed, {
            conversation_id: conversationId,
          });
          return feed.prompts.find((item) => Boolean(item.lease_id)) ?? null;
        },
        { timeoutMs: 15_000, label: "fenced prompt to appear in feed" },
      );

      const questionId = prompt.questions?.[0]?.id ?? question;
      await stack.client.mutation(answerPrompt, {
        conversation_id: conversationId,
        run: prompt.run,
        turn_id: prompt.turn_id,
        prompt_id: prompt.prompt_id,
        lease_id: prompt.lease_id!,
        answer: { answers: { [questionId]: { answers: ["Blue"] } } },
      });

      const responsesPath = join(stack.fakeClaudeDir, "responses");
      const received = await waitUntil(
        async () => {
          const rows = readJsonLines(responsesPath);
          return rows.length > 0 ? rows : null;
        },
        {
          timeoutMs: 6_000,
          label: "fake Claude to receive control_response for prompt answer",
        },
      );
      expect(received.length).toBeGreaterThan(0);
    },
  );

  test.failing(
    "Escape interrupts a turn (known failure: session-input does not call ProviderOwnedSession.interrupt yet)",
    async () => {
      expect(conversationId).toBeTruthy();
      const interruptsPath = join(stack.fakeClaudeDir, "interrupts");
      const interruptsBefore = readJsonLines(interruptsPath).length;
      const requestId = `esc-${randomUUID()}`;
      await stack.client.mutation(sendEscapeToSession, {
        conversation_id: conversationId,
        pressed_at: Date.now(),
        request_id: requestId,
      });

      const outcome = await waitUntil(
        async () => {
          const rows = await stack.client.query(sessionCommandResults, {
            request_ids: [requestId],
          });
          const row = rows.find((item) => item._id === requestId);
          return row && row.executed_at !== null ? row : null;
        },
        { timeoutMs: 15_000, label: "Escape command to settle" },
      );
      expect(outcome.error).toBeNull();

      const interrupts = await waitUntil(
        async () => {
          const rows = readJsonLines(interruptsPath);
          return rows.length > interruptsBefore ? rows : null;
        },
        {
          timeoutMs: 5_000,
          label: "fake Claude to receive interrupt control_request",
        },
      );
      expect(interrupts.length).toBeGreaterThan(interruptsBefore);
    },
  );

  test.failing(
    "stopping a session does not respawn it (known failure: executionWorkFor still returns killed rows)",
    async () => {
      expect(conversationId).toBeTruthy();
      const pidPath = join(stack.fakeClaudeDir, "pid");
      const launchesPath = join(stack.fakeClaudeDir, "launches");
      const pidBefore = Number(readFileSync(pidPath, "utf8").trim());
      expect(Number.isInteger(pidBefore) && pidBefore > 0).toBe(true);
      const launchesBefore = readJsonLines(launchesPath).length;

      await stack.client.mutation(killSession, {
        conversation_id: conversationId,
        mark_completed: true,
      });

      await waitUntil(async () => !isPidAlive(pidBefore), {
        timeoutMs: 10_000,
        label: "stopped fake Claude process to exit",
      });

      await Bun.sleep(5_000);
      const launchesAfter = readJsonLines(launchesPath).length;
      expect(launchesAfter).toBe(launchesBefore);
    },
  );
});

import { expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  FENCED_EXECUTION_PROTOCOL_VERSION,
  FENCED_RUNTIME_CAPABILITIES,
} from "@codecast/agent-clients/executionBinding";
import {
  createPromptCommandPump,
  type EdgeTransport,
  type PromptCommandLatency,
} from "@codecast/edge-client";
import type { CanonicalEvent } from "@codecast/edge-contract";
import { createProviderAdapter } from "@codecast/provider-adapter";
import { api, internal } from "../../apps/server/convex/_generated/api";
import { asUser } from "../../apps/server/test-helpers/database.testkit";
import {
  boot,
  machine,
  setupRunLease,
} from "../../apps/server/test-helpers/run-lease.testkit";

const fakeClaudePath = resolve(
  import.meta.dir,
  "../../apps/cli/src/test-helpers/fake-owned-claude.ts",
);
const fakeCodexPath = resolve(
  import.meta.dir,
  "../../packages/provider-adapter/test/fake-app-server.ts",
);

async function waitFor<T>(
  check: () => T | undefined | false | Promise<T | undefined | false>,
  label: string,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function lastStartedTurn(events: readonly CanonicalEvent[]): string | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event?.kind === "turn.started") return event.turn;
  }
  return null;
}

function readJsonLines(filePath: string): Record<string, unknown>[] {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function createServerTransport(
  f: Awaited<ReturnType<typeof setupRunLease>>,
): EdgeTransport {
  return async (operation, request) => {
    const response = await f.t.fetch(`/edge/v1/${operation}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${f.bearer}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(request),
    });
    return {
      status: response.status,
      body: await response.json(),
      retryAfterHeader: response.headers.get("retry-after"),
    };
  };
}

test("real permissions:answerPrompt round trips permission, AskUserQuestion, and ExitPlanMode into fake-owned-claude", async () => {
  const directory = mkdtempSync(join(tmpdir(), "e2e-claude-prompt-"));
  const f = await setupRunLease();
  const browser = asUser(f.t, f.owner);
  const lease = await f.claim("claude-prompt-lease");
  if (lease.status !== "granted") throw new Error("Expected run lease");

  await f.t.mutation(api.executionBindings.registerExecutionDaemonBoot, {
    owner_device_id: machine,
    daemon_boot_id: boot,
    owned_agents: ["claude"],
    api_token: f.bearer,
  });

  const adapter = createProviderAdapter({
    provider: { agent: "claude", version: "2.1.319" },
    command: [
      "/usr/bin/env",
      `FAKE_CLAUDE_DIR=${directory}`,
      process.execPath,
      fakeClaudePath,
    ],
    retainRaw: () => {},
    uniquePromptIds: true,
  });
  const opened = await adapter.start({
    session: String(f.conversation),
    run: 1,
    afterSeq: 0,
    cwd: directory,
    fencing_token: lease.fencing_token,
  });
  if (opened.status !== "opened") {
    throw new Error(`Failed to open fake Claude: ${opened.status}`);
  }
  const session = opened.session;

  const appended: CanonicalEvent[] = [];
  const latencies: PromptCommandLatency[] = [];
  let stopReader = false;

  const reader = (async () => {
    for await (const event of session.events) {
      if (stopReader) break;
      if (event.kind === "message.delta") continue;
      const result = await f.t.mutation(internal.edgeRunLease.append, {
        ...f.requestFence(lease.fencing_token),
        events_json: JSON.stringify([event]),
      });
      expect(result).toMatchObject({ status: "appended" });
      appended.push(event);
    }
  })();

  const pump = createPromptCommandPump({
    transport: createServerTransport(f),
    machine,
    boot,
    onLatency: (entry) => latencies.push(entry),
    target: {
      inspect: (sessionId) =>
        sessionId === String(f.conversation)
          ? {
              run: 1,
              fencing_token: lease.fencing_token,
              openPromptIds: (session.getPendingPrompts?.() ?? []).map(
                ({ id }) => id,
              ),
            }
          : undefined,
      answer: (sessionId, request, signal) =>
        sessionId === String(f.conversation)
          ? session.answer(request, signal)
          : Promise.resolve({ status: "closed" as const }),
      hasOpenPrompts: () => (session.getPendingPrompts?.() ?? []).length > 0,
    },
  });

  try {
    const cases = [
      {
        label: "permission",
        text: "perm:echo hello",
        answer: { behavior: "allow" as const },
        requestId: "perm-1",
        expectedResponse: {
          behavior: "allow",
          updatedInput: { command: "echo hello" },
          toolUseID: "toolu_perm",
        },
      },
      {
        label: "AskUserQuestion",
        text: "ask:Which color?",
        answer: { option_id: "0" },
        requestId: "ask-1",
        expectedResponse: {
          behavior: "allow",
          updatedInput: {
            questions: [
              { question: "Which color?", options: [{ label: "Blue" }] },
            ],
            answers: { "Which color?": "Blue" },
          },
          toolUseID: "toolu_ask",
        },
      },
      {
        label: "ExitPlanMode",
        text: "plan:Ship prompt pump",
        answer: { behavior: "allow" as const },
        requestId: "plan-1",
        expectedResponse: {
          behavior: "allow",
          updatedInput: { plan: "Ship prompt pump" },
          toolUseID: "toolu_plan",
        },
      },
    ];

    const measuredMs: Record<string, number> = {};
    for (const [index, entry] of cases.entries()) {
      const openedCountBefore = appended.filter(
        (event) => event.kind === "prompt.opened",
      ).length;
      const responsesBefore = readJsonLines(
        join(directory, "responses"),
      ).length;

      const currentTurn =
        appended.filter((event) => event.kind === "turn.started").length >
        appended.filter((event) => event.kind === "turn.ended").length
          ? lastStartedTurn(appended)
          : null;
      await session.steer({
        expected: {
          run: 1,
          fencing_token: lease.fencing_token,
          turn: currentTurn,
        },
        delivery_id: `delivery-${index + 1}`,
        authors: [{ kind: "person", id: String(f.owner) }],
        input: [{ type: "text", text: entry.text }],
      });

      const promptEvent = await waitFor(() => {
        const prompts = appended.filter(
          (event) => event.kind === "prompt.opened",
        );
        return prompts.length > openedCountBefore ? prompts.at(-1) : undefined;
      }, `${entry.label} prompt.opened appended`);

      const promptId =
        promptEvent.kind === "prompt.opened" ? promptEvent.body.prompt_id : "";
      const address = await waitFor(
        async () =>
          (await browser.query(api.permissions.getPromptAddress, {
            conversation_id: f.conversation,
            run: 1,
            turn_id: promptEvent.turn!,
            prompt_id: promptId,
          })) ?? undefined,
        `${entry.label} prompt address`,
      );

      const startedAt = performance.now();
      const commandId = await browser.mutation(api.permissions.answerPrompt, {
        ...address,
        answer: entry.answer,
      });

      const work = await f.t.query(api.executionBindings.listExecutionWork, {
        owner_device_id: machine,
        daemon_boot_id: boot,
        protocol_version: FENCED_EXECUTION_PROTOCOL_VERSION,
        capabilities: [...FENCED_RUNTIME_CAPABILITIES],
        owned_agents: ["claude"],
        api_token: f.bearer,
      });
      expect(work[0]?.pendingPromptAnswerId).toBe(String(commandId));

      pump.wake();

      const response = await waitFor(() => {
        const all = readJsonLines(join(directory, "responses"));
        return all.length > responsesBefore ? all.at(-1) : undefined;
      }, `${entry.label} control_response in fake-owned-claude`);
      measuredMs[entry.label] = Math.round(performance.now() - startedAt);

      expect(response).toEqual({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: entry.requestId,
          response: entry.expectedResponse,
        },
      });

      await waitFor(
        () =>
          appended.some(
            (event) =>
              event.kind === "prompt.settled" &&
              event.body.prompt_id === promptId,
          ),
        `${entry.label} prompt.settled appended`,
      );
    }

    const rows = await f.t.run(({ db }) =>
      db.query("edge_prompt_answers").collect(),
    );
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.finished_at !== undefined)).toBe(true);
    expect(latencies).toHaveLength(3);
    for (const ms of Object.values(measuredMs)) {
      expect(ms).toBeLessThan(2_000);
    }
  } finally {
    stopReader = true;
    await pump.close();
    await session.close();
    await adapter.dispose();
    await reader.catch(() => {});
    rmSync(directory, { recursive: true, force: true });
  }
}, 20_000);

test("real permissions:answerPrompt round trips permission and AskUserQuestion into fake Codex app-server", async () => {
  const directory = mkdtempSync(join(tmpdir(), "e2e-codex-prompt-"));
  const f = await setupRunLease();
  const browser = asUser(f.t, f.owner);
  const lease = await f.claim("codex-prompt-lease");
  if (lease.status !== "granted") throw new Error("Expected run lease");

  await f.t.mutation(api.executionBindings.registerExecutionDaemonBoot, {
    owner_device_id: machine,
    daemon_boot_id: boot,
    owned_agents: ["codex"],
    api_token: f.bearer,
  });

  const adapter = createProviderAdapter({
    provider: { agent: "codex", version: "0.153.4" },
    command: [process.execPath, fakeCodexPath, directory],
    retainRaw: () => {},
    uniquePromptIds: true,
  });
  const opened = await adapter.start({
    session: String(f.conversation),
    run: 1,
    afterSeq: 0,
    cwd: directory,
    fencing_token: lease.fencing_token,
  });
  if (opened.status !== "opened") {
    throw new Error(`Failed to open fake Codex: ${opened.status}`);
  }
  const session = opened.session;
  const threadId = session.getCheckpoint();

  const appended: CanonicalEvent[] = [];
  const latencies: PromptCommandLatency[] = [];
  let stopReader = false;
  let commandCounter = 0;

  const sendFakeCommand = (payload: object) => {
    const name = `${String(++commandCounter).padStart(4, "0")}.command`;
    writeFileSync(join(directory, name), JSON.stringify(payload));
  };

  const reader = (async () => {
    for await (const event of session.events) {
      if (stopReader) break;
      if (event.kind === "message.delta") continue;
      const result = await f.t.mutation(internal.edgeRunLease.append, {
        ...f.requestFence(lease.fencing_token),
        events_json: JSON.stringify([event]),
      });
      expect(result).toMatchObject({ status: "appended" });
      appended.push(event);
    }
  })();

  const pump = createPromptCommandPump({
    transport: createServerTransport(f),
    machine,
    boot,
    onLatency: (entry) => latencies.push(entry),
    target: {
      inspect: (sessionId) =>
        sessionId === String(f.conversation)
          ? {
              run: 1,
              fencing_token: lease.fencing_token,
              openPromptIds: (session.getPendingPrompts?.() ?? []).map(
                ({ id }) => id,
              ),
            }
          : undefined,
      answer: (sessionId, request, signal) =>
        sessionId === String(f.conversation)
          ? session.answer(request, signal)
          : Promise.resolve({ status: "closed" as const }),
      hasOpenPrompts: () => (session.getPendingPrompts?.() ?? []).length > 0,
    },
  });

  try {
    await session.steer({
      expected: {
        run: 1,
        fencing_token: lease.fencing_token,
        turn: null,
      },
      delivery_id: "codex-delivery-1",
      authors: [{ kind: "person", id: String(f.owner) }],
      input: [{ type: "text", text: "run checks" }],
    });

    const turnStarted = await waitFor(
      () => appended.find((event) => event.kind === "turn.started"),
      "codex turn.started",
    );
    const turnId = turnStarted.turn!;

    const cases = [
      {
        label: "permission",
        frame: {
          id: "req-perm-1",
          method: "item/commandExecution/requestApproval",
          params: {
            threadId,
            turnId,
            itemId: "item-perm-1",
            command: "ls -la",
            reason: "List directory",
            availableDecisions: ["accept", "decline"],
          },
        },
        answer: { behavior: "allow" as const },
        expectedMessage: {
          jsonrpc: "2.0",
          id: "req-perm-1",
          result: { decision: "accept" },
        },
      },
      {
        label: "AskUserQuestion",
        frame: {
          id: "req-ask-1",
          method: "item/tool/requestUserInput",
          params: {
            threadId,
            turnId,
            itemId: "item-ask-1",
            questions: [
              {
                id: "q1",
                question: "Pick a color",
                isSecret: false,
                options: [{ label: "Blue", description: "Cool" }],
              },
            ],
          },
        },
        answer: { answers: { q1: { answers: ["Blue"] } } },
        expectedMessage: {
          jsonrpc: "2.0",
          id: "req-ask-1",
          result: { answers: { q1: { answers: ["Blue"] } } },
        },
      },
    ];

    const measuredMs: Record<string, number> = {};
    for (const entry of cases) {
      const openedCountBefore = appended.filter(
        (event) => event.kind === "prompt.opened",
      ).length;
      const answersBefore = readJsonLines(join(directory, "effects")).filter(
        (effect) => effect.action === "answer",
      ).length;

      sendFakeCommand({ frame: entry.frame });

      const promptEvent = await waitFor(() => {
        const prompts = appended.filter(
          (event) => event.kind === "prompt.opened",
        );
        return prompts.length > openedCountBefore ? prompts.at(-1) : undefined;
      }, `codex ${entry.label} prompt.opened`);

      const promptId =
        promptEvent.kind === "prompt.opened" ? promptEvent.body.prompt_id : "";
      const address = await browser.query(api.permissions.getPromptAddress, {
        conversation_id: f.conversation,
        run: 1,
        turn_id: turnId,
        prompt_id: promptId,
      });
      if (!address) throw new Error(`Expected ${entry.label} prompt address`);

      const startedAt = performance.now();
      const commandId = await browser.mutation(api.permissions.answerPrompt, {
        ...address,
        answer: entry.answer,
      });

      const work = await f.t.query(api.executionBindings.listExecutionWork, {
        owner_device_id: machine,
        daemon_boot_id: boot,
        protocol_version: FENCED_EXECUTION_PROTOCOL_VERSION,
        capabilities: [...FENCED_RUNTIME_CAPABILITIES],
        owned_agents: ["codex"],
        api_token: f.bearer,
      });
      expect(work[0]?.pendingPromptAnswerId).toBe(String(commandId));

      pump.wake();

      const answerEffect = await waitFor(() => {
        const all = readJsonLines(join(directory, "effects")).filter(
          (effect) => effect.action === "answer",
        );
        return all.length > answersBefore ? all.at(-1) : undefined;
      }, `codex ${entry.label} answer in fake-app-server`);
      measuredMs[entry.label] = Math.round(performance.now() - startedAt);

      expect(answerEffect.message).toEqual(entry.expectedMessage);
    }

    const rows = await f.t.run(({ db }) =>
      db.query("edge_prompt_answers").collect(),
    );
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.finished_at !== undefined)).toBe(true);
    expect(latencies).toHaveLength(2);
    for (const ms of Object.values(measuredMs)) {
      expect(ms).toBeLessThan(2_000);
    }
  } finally {
    stopReader = true;
    await pump.close();
    await session.close();
    await adapter.dispose();
    await reader.catch(() => {});
    rmSync(directory, { recursive: true, force: true });
  }
}, 20_000);

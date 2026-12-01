import {
  fixtureExecutionWork,
  registerFixtureBoot,
} from "../../apps/server/test-helpers/execution-boot.testkit";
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
import { cardPromptDigest } from "../../apps/server/test-helpers/approval-card-digest.testkit";
import {
  boot,
  machine,
  setupRunLease,
} from "../../apps/server/test-helpers/run-lease.testkit";

import type { FunctionArgs } from "convex/server";

async function openCard(
  fixture: Awaited<ReturnType<typeof setupRunLease>>,
  fencingToken: string,
  event: CanonicalEvent,
  answer: FunctionArgs<typeof api.approvalDecisions.answer>["answer"],
) {
  if (event.kind !== "prompt.opened" || !event.turn)
    throw new Error("Expected an open prompt event");
  const promptId = event.body.prompt_id;
  const question =
    answer.type === "option"
      ? {
          type: "input" as const,
          summary: "Choose an option",
          questions: [
            {
              id: "0",
              label: "Choice",
              options: [{ id: answer.option_id, label: "Approve" }],
            },
          ],
        }
      : answer.type === "answers"
        ? {
            type: "input" as const,
            summary: "Answer a question",
            questions: Object.keys(answer.answers).map((id) => ({
              id,
              label: id,
              allow_text: true,
            })),
          }
        : undefined;
  const decision = await fixture.t.mutation(api.approvalDecisions.decide, {
    api_token: fixture.bearer,
    conversation_id: fixture.conversation,
    run_id: "fenced:1",
    fencing_token: fencingToken,
    request_key: promptId,
    stage: "provider_asked",
    kind: question ? "question_routine" : "permission",
    aspects: [
      {
        class: question ? "question" : "plain",
        permission: question ? "question" : "bash",
        patterns: question ? [] : ["ls"],
        always: question ? [] : ["ls"],
      },
    ],
    tool_name: question ? "AskUserQuestion" : "Bash",
    arguments_preview: event.body.summary ?? "Approval request",
    question,
    fenced_prompt_id: promptId,
    fenced_prompt_turn_id: event.turn,
  });
  if (!("card_id" in decision) || !decision.card_id)
    throw new Error("Expected an approval card");
  return {
    id: decision.card_id,
    promptId,
    async queuedAnswer() {
      const row = await fixture.t.run(({ db }) =>
        db
          .query("edge_prompt_answers")
          .withIndex("by_conversation_request_key", (q) =>
            q
              .eq("conversation_id", fixture.conversation)
              .eq("request_key", promptId),
          )
          .unique(),
      );
      if (!row) throw new Error("Expected a queued answer");
      return row._id;
    },
  };
}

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

  await registerFixtureBoot(f.t, {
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
        answer: { type: "allow" as const },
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
        answer: { type: "option" as const, option_id: "0#0" },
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
        answer: { type: "option" as const, option_id: "approve" },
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

      const card = await openCard(
        f,
        lease.fencing_token,
        promptEvent,
        entry.answer,
      );
      const startedAt = performance.now();
      expect(
        await browser.mutation(api.approvalDecisions.answer, {
          card_id: card.id,
          answer: entry.answer,
          remember: false,
          prompt_digest: await cardPromptDigest(f.t, card.id),
        }),
      ).toMatchObject({ status: "accepted" });
      const commandId = await card.queuedAnswer();

      const work = await fixtureExecutionWork(f.t, {
        owner_device_id: machine,
        daemon_boot_id: boot,
        protocol_version: FENCED_EXECUTION_PROTOCOL_VERSION,
        capabilities: [...FENCED_RUNTIME_CAPABILITIES],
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
              event.body.prompt_id === card.promptId,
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

  await registerFixtureBoot(f.t, {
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
        answer: { type: "allow" as const },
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
        answer: { type: "answers" as const, answers: { q1: ["Blue"] } },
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

      const card = await openCard(
        f,
        lease.fencing_token,
        promptEvent,
        entry.answer,
      );
      const startedAt = performance.now();
      expect(
        await browser.mutation(api.approvalDecisions.answer, {
          card_id: card.id,
          answer: entry.answer,
          remember: false,
          prompt_digest: await cardPromptDigest(f.t, card.id),
        }),
      ).toMatchObject({ status: "accepted" });
      const commandId = await card.queuedAnswer();

      const work = await fixtureExecutionWork(f.t, {
        owner_device_id: machine,
        daemon_boot_id: boot,
        protocol_version: FENCED_EXECUTION_PROTOCOL_VERSION,
        capabilities: [...FENCED_RUNTIME_CAPABILITIES],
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

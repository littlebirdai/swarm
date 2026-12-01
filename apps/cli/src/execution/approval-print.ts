import {
  createProviderAdapter,
  MIN_PROVIDER_VERSIONS,
  type AppServerPromptDetails,
} from "@codecast/provider-adapter";
import type { StartSpec } from "@codecast/provider-contract";
import type { ServerResponse } from "node:http";
import type { SyncService } from "../syncService";
import { launchBinary } from "../launchCommand";
import {
  answerUnfencedClaudePrompt,
  registerUnfencedApproval,
} from "./approval-decision-client";
import { serveUnfencedClaudeHook } from "./approval-hook-server";
import { claudeProjectInstructions } from "./approval-launch";
import {
  checkOwnedProviderSettings,
  ownedClaudeSettings,
  resolveOwnedClaudeAccount,
} from "./owned-launch-env";
import { ownedProviderEnv } from "./provider-env";
import { runAcpApprovalPrint } from "./acp-approval-print";
import {
  runCodexApprovalPrint,
  type CodexPrintInput,
} from "./codex-approval-print";

export type ClaudePrintInput = {
  prompt: string;
  cwd: string;
  sessionId: string;
  parentConversationId?: string;
  resume: boolean;
  unattended: boolean;
  model?: string;
  effort?: string;
  maxTurns?: number;
  toolFence?: string[];
  disallowedTools?: string[];
  systemPrompt?: string;
  appendSystemPrompt?: string;
  jsonSchema?: string;
  outputFormat?: "text" | "json" | "stream-json";
};

export async function runClaudePrint(
  input: ClaudePrintInput,
  sync: SyncService,
  signal: AbortSignal,
  output: (text: string) => void,
) {
  signal.throwIfAborted();
  const run = await registerUnfencedApproval(sync, {
    agent: "claude",
    cwd: input.cwd,
    session_id: input.sessionId,
    parent_conversation_id: input.parentConversationId,
    unattended: input.unattended,
    tool_fence: input.toolFence,
    channel: "structured",
    launch: {},
    fork: false,
  });
  const commands = new AbortController();
  const commandSignal = AbortSignal.any([signal, commands.signal]);
  const runProvider = async () => {
    const account = resolveOwnedClaudeAccount({
      target: {
        conversationId: run.conversation_id,
        epoch: 1,
        projectPath: input.cwd,
        requestedAgent: "claude",
        transport: "sdk",
      },
    });
    checkOwnedProviderSettings(account, input.cwd);
    const env = ownedProviderEnv("claude", account, {
      CODECAST_CONVERSATION_ID: run.conversation_id,
      CODECAST_RUN_ID: run.run_id,
    });
    const instructions = claudeProjectInstructions(input.cwd);
    const hook = await serveUnfencedClaudeHook(
      run,
      { cwd: input.cwd },
      input.sessionId,
    );
    const entries = new Map<string, AppServerPromptDetails>();
    let result: { result?: string; is_error?: boolean } | undefined;
    const adapter = createProviderAdapter({
      provider: { agent: "claude", version: MIN_PROVIDER_VERSIONS.claude },
      command: [
        launchBinary("claude"),
        ...(input.effort ? ["--effort", input.effort] : []),
        ...(input.maxTurns ? ["--max-turns", String(input.maxTurns)] : []),
        ...(input.jsonSchema ? ["--json-schema", input.jsonSchema] : []),
        ...(input.disallowedTools?.length
          ? ["--disallowedTools", ...input.disallowedTools]
          : []),
      ],
      env,
      approvalRunId: run.run_id,
      claudeProjectInstructions: instructions,
      onClaudePrompt: (prompt) => entries.set(prompt.promptId, prompt),
      retainRaw(frame) {
        if (frame.disposition !== "decoded") return;
        if (input.outputFormat === "stream-json") output(frame.line + "\n");
        const body = JSON.parse(frame.line);
        if (body.type === "result") result = body;
      },
    });
    try {
      const spec: StartSpec = {
        cwd: input.cwd,
        session: run.conversation_id,
        run: 1,
        afterSeq: 0,
        fencing_token: crypto.randomUUID(),
        options: {
          sessionId: input.sessionId,
          settings: ownedClaudeSettings({}, hook.preCheck),
          ...(input.model ? { model: input.model } : {}),
          ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
          ...(input.appendSystemPrompt
            ? { appendSystemPrompt: input.appendSystemPrompt }
            : {}),
        },
      };
      const opened = input.resume
        ? await adapter.resume({ ...spec, checkpoint: input.sessionId }, signal)
        : await adapter.start(spec, signal);
      if (opened.status !== "opened")
        throw new Error("message" in opened ? opened.message : opened.status);
      const { session } = opened;
      const expected = { run: spec.run, fencing_token: spec.fencing_token };
      const iterator = session.events[Symbol.asyncIterator]();
      const delivered = await session.steer(
        {
          expected: { ...expected, turn: null },
          delivery_id: crypto.randomUUID(),
          authors: [{ kind: "agent", id: "system:managed_print" }],
          input: [{ type: "text", text: input.prompt }],
        },
        signal,
      );
      if (delivered.status === "refused" || delivered.status === "unsupported")
        throw new Error(
          "message" in delivered ? delivered.message : delivered.status,
        );
      const abort = () => void session.close().catch(() => {});
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      try {
        for (;;) {
          const event = await iterator.next();
          if (event.done) break;
          if (event.value.kind === "prompt.opened") {
            const id = event.value.body.prompt_id;
            const prompt = entries.get(id);
            entries.delete(id);
            if (!prompt) continue;
            void answerUnfencedClaudePrompt(
              run,
              prompt,
              input.cwd,
              commandSignal,
            )
              .then((answer) =>
                session.answer(
                  {
                    expected: { ...expected, prompt_id: id },
                    by: { kind: "agent", id: "system:approval_policy" },
                    answer,
                  },
                  commandSignal,
                ),
              )
              .catch(() => {});
          } else if (event.value.kind === "turn.ended") {
            break;
          }
        }
      } finally {
        signal.removeEventListener("abort", abort);
      }
      signal.throwIfAborted();
      if (!result) throw new Error("Claude ended without a result.");
      if (input.outputFormat === "json") output(JSON.stringify(result) + "\n");
      else if (input.outputFormat !== "stream-json" && result.result)
        output(result.result + "\n");
      return result.is_error ? 1 : 0;
    } finally {
      commands.abort();
      hook.close();
      await adapter.dispose();
    }
  };
  try {
    return await runProvider();
  } finally {
    await run.end();
  }
}

export async function serveApprovalPrint(
  agent: "claude" | "codex" | "grok",
  body: string,
  sync: SyncService,
  response: ServerResponse,
) {
  let input: ClaudePrintInput & CodexPrintInput;
  try {
    input = JSON.parse(body);
    if (
      !input ||
      typeof input.prompt !== "string" ||
      !input.prompt.trim() ||
      typeof input.cwd !== "string" ||
      !input.cwd.trim() ||
      ((agent === "claude" || input.sessionId !== undefined) &&
        (typeof input.sessionId !== "string" ||
          !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(
            input.sessionId,
          ))) ||
      (agent === "claude" && typeof input.resume !== "boolean") ||
      typeof input.unattended !== "boolean" ||
      (input.parentConversationId !== undefined &&
        (typeof input.parentConversationId !== "string" ||
          !/^[a-z0-9]{32}$/.test(input.parentConversationId))) ||
      (input.maxTurns !== undefined &&
        (!Number.isSafeInteger(input.maxTurns) || input.maxTurns < 1)) ||
      (input.outputFormat !== undefined &&
        !["text", "json", "stream-json"].includes(input.outputFormat)) ||
      [
        input.model,
        input.effort,
        input.systemPrompt,
        input.appendSystemPrompt,
        input.jsonSchema,
      ].some((value) => value !== undefined && typeof value !== "string") ||
      [input.toolFence, input.disallowedTools].some(
        (list) =>
          list !== undefined &&
          (!Array.isArray(list) ||
            list.some(
              (item) =>
                typeof item !== "string" ||
                !item.trim() ||
                item.startsWith("-"),
            )),
      )
    )
      throw new Error();
  } catch {
    response.writeHead(400).end("Invalid approval print payload.");
    return;
  }
  const controller = new AbortController();
  response.once("close", () => controller.abort());
  response.writeHead(200, { "Content-Type": "application/x-ndjson" });
  response.flushHeaders();
  const send = (value: object) => {
    if (!controller.signal.aborted)
      response.write(JSON.stringify(value) + "\n");
  };
  try {
    const print = {
      claude: runClaudePrint,
      codex: runCodexApprovalPrint,
      grok: runAcpApprovalPrint,
    }[agent];
    const code = await print(input, sync, controller.signal, (text) =>
      send({ text }),
    );
    send({ code });
  } catch (error) {
    send({
      error: error instanceof Error ? error.message : "Managed print failed.",
    });
  } finally {
    response.end();
  }
}

import {
  createProviderAdapter,
  MIN_PROVIDER_VERSIONS,
  type AppServerPromptDetails,
} from "@codecast/provider-adapter";
import type { StartSpec } from "@codecast/provider-contract";
import type { SyncService } from "../syncService";
import { launchBinary } from "../launchCommand";
import {
  answerUnfencedCodexPrompt,
  registerUnfencedApproval,
} from "./approval-decision-client";
import { serveUnfencedCodexHook } from "./approval-hook-server";
import { codexLaunchPolicy } from "./codex-launch-policy";
import { checkCodexApprovalRules } from "./codex-approval-rules";
import {
  checkOwnedProviderSettings,
  resolveOwnedCodexAccount,
} from "./owned-launch-env";
import { ownedProviderEnv } from "./provider-env";

export type CodexPrintInput = {
  prompt: string;
  cwd: string;
  sessionId?: string;
  parentConversationId?: string;
  unattended: boolean;
  model?: string;
  effort?: string;
  toolFence?: string[];
  appendSystemPrompt?: string;
  outputFormat?: "text" | "json" | "stream-json";
};

export async function runCodexApprovalPrint(
  input: CodexPrintInput,
  sync: SyncService,
  signal: AbortSignal,
  output: (text: string) => void,
) {
  signal.throwIfAborted();
  const ownership = {
    conversationId: crypto.randomUUID(),
    epoch: 1,
    projectPath: input.cwd,
    requestedAgent: "codex" as const,
    transport: "app-server" as const,
  };
  const account = resolveOwnedCodexAccount({ target: ownership });
  checkOwnedProviderSettings(account, input.cwd);
  const env = ownedProviderEnv("codex", account);
  checkCodexApprovalRules(input.cwd, env.CODEX_HOME);
  const policy = await codexLaunchPolicy(sync, account, input.cwd, {
    sessionId: input.sessionId,
  });
  let threadId: string | undefined;
  let run: Awaited<ReturnType<typeof registerUnfencedApproval>> | undefined;
  const hook = await serveUnfencedCodexHook(
    input.cwd,
    () => threadId,
    () => run,
  );
  const details = new Map<string, AppServerPromptDetails>();
  const commands = new AbortController();
  const commandSignal = AbortSignal.any([signal, commands.signal]);
  const raw =
    input.outputFormat === "json" || input.outputFormat === "stream-json";
  const provider = createProviderAdapter({
    provider: { agent: "codex", version: MIN_PROVIDER_VERSIONS.codex },
    command: [launchBinary("codex"), "app-server", ...policy.args],
    env,
    codexApprovalHookCommand: hook.command,
    onAppServerPrompt: (prompt) => details.set(prompt.promptId, prompt),
    onNoOpenTurnPrompt(prompt) {
      if (run)
        void answerUnfencedCodexPrompt(
          run,
          prompt,
          input.cwd,
          commandSignal,
          false,
        ).catch(() => {});
    },
    retainRaw: () => {},
  });
  try {
    const spec: StartSpec = {
      cwd: input.cwd,
      session: ownership.conversationId,
      run: ownership.epoch,
      afterSeq: 0,
      fencing_token: crypto.randomUUID(),
      options: {
        ...(input.model ? { model: input.model } : {}),
        ...(input.effort
          ? { config: { model_reasoning_effort: input.effort } }
          : {}),
        ...(input.appendSystemPrompt
          ? { developerInstructions: input.appendSystemPrompt }
          : {}),
      },
    };
    const opened = input.sessionId
      ? await provider.resume({ ...spec, checkpoint: input.sessionId }, signal)
      : await provider.start(spec, signal);
    if (opened.status !== "opened")
      throw new Error("message" in opened ? opened.message : opened.status);
    const { session } = opened;
    threadId = session.getCheckpoint();
    run = await registerUnfencedApproval(sync, {
      agent: "codex",
      cwd: input.cwd,
      session_id: threadId,
      parent_conversation_id: input.parentConversationId,
      unattended: input.unattended,
      tool_fence: input.toolFence,
      channel: "structured",
      launch: policy.launch,
      fork: false,
    });
    if (raw)
      output(
        JSON.stringify({ type: "thread.started", thread_id: threadId }) + "\n",
      );
    else output(`session id: ${threadId}\n`);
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
    if (!["accepted", "duplicate"].includes(delivered.status))
      throw new Error(
        "message" in delivered ? delivered.message : delivered.status,
      );
    const abort = () => void session.close().catch(() => {});
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    try {
      for (;;) {
        const next = await iterator.next();
        if (next.done) break;
        const event = next.value;
        if (event.kind === "message.delta") {
          output(
            raw
              ? JSON.stringify({
                  type: "item.updated",
                  item: {
                    type: "agent_message",
                    id: event.body.message_id,
                    text: event.body.text,
                  },
                }) + "\n"
              : event.body.text,
          );
        }
        if (event.kind === "turn.ended")
          return event.body.reason === "completed" ? 0 : 1;
        if (event.kind !== "prompt.opened") continue;
        const id = event.body.prompt_id;
        const prompt = details.get(id);
        details.delete(id);
        if (!prompt) continue;
        void answerUnfencedCodexPrompt(
          run,
          prompt,
          input.cwd,
          commandSignal,
          event.turn !== null,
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
      }
      signal.throwIfAborted();
      throw new Error("Codex ended without a result.");
    } finally {
      signal.removeEventListener("abort", abort);
    }
  } finally {
    commands.abort();
    hook.close();
    await provider.dispose();
    await run?.end();
  }
}

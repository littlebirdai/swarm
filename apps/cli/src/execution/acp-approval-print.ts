import {
  createProviderAdapter,
  MIN_PROVIDER_VERSIONS,
  type AppServerPromptDetails,
} from "@codecast/provider-adapter";
import type { StartSpec } from "@codecast/provider-contract";
import type { SyncService } from "../syncService";
import { launchBinary } from "../launchCommand";
import {
  answerUnfencedAcpPrompt,
  registerUnfencedApproval,
} from "./approval-decision-client";
import type { CodexPrintInput } from "./codex-approval-print";

export async function runAcpApprovalPrint(
  input: CodexPrintInput,
  sync: SyncService,
  signal: AbortSignal,
  output: (text: string) => void,
) {
  signal.throwIfAborted();
  const details = new Map<string, AppServerPromptDetails>();
  const provider = createProviderAdapter({
    provider: { agent: "grok", version: MIN_PROVIDER_VERSIONS.grok },
    command: [
      launchBinary("grok"),
      "agent",
      ...(input.model ? ["-m", input.model] : []),
      ...(input.effort ? ["--reasoning-effort", input.effort] : []),
      "stdio",
    ],
    env: process.env,
    onAcpPrompt: (prompt) => details.set(prompt.promptId, prompt),
    retainRaw: () => {},
  });
  const commands = new AbortController();
  const commandSignal = AbortSignal.any([signal, commands.signal]);
  let run: Awaited<ReturnType<typeof registerUnfencedApproval>> | undefined;
  try {
    const spec: StartSpec = {
      session: crypto.randomUUID(),
      run: 1,
      cwd: input.cwd,
      afterSeq: 0,
      fencing_token: crypto.randomUUID(),
    };
    const opened = input.sessionId
      ? await provider.resume({ ...spec, checkpoint: input.sessionId }, signal)
      : await provider.start(spec, signal);
    if (opened.status !== "opened")
      throw new Error("message" in opened ? opened.message : opened.status);
    const { session } = opened;
    const registration = await registerUnfencedApproval(sync, {
      agent: "grok",
      cwd: input.cwd,
      session_id: session.getCheckpoint(),
      parent_conversation_id: input.parentConversationId,
      unattended: input.unattended,
      tool_fence: input.toolFence,
      channel: "structured",
      launch: {},
      fork: false,
    });
    run = registration;
    const expected = { run: spec.run, fencing_token: spec.fencing_token };
    const events = session.events[Symbol.asyncIterator]();
    const launch = await session.steer(
      {
        expected: { ...expected, turn: null },
        delivery_id: crypto.randomUUID(),
        authors: [{ kind: "agent", id: "system:managed_print" }],
        input: [
          {
            type: "text",
            text: [input.appendSystemPrompt, input.prompt]
              .filter(Boolean)
              .join("\n\n"),
          },
        ],
      },
      signal,
    );
    if (launch.status !== "accepted" && launch.status !== "duplicate")
      throw new Error("message" in launch ? launch.message : launch.status);
    const abort = () => void session.close().catch(() => {});
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const text: string[] = [];
    try {
      for (;;) {
        const next = await events.next();
        if (next.done) break;
        const event = next.value;
        if (event.kind === "message.delta") {
          if (input.outputFormat === "json") text.push(event.body.text);
          else if (input.outputFormat === "stream-json")
            output(JSON.stringify(event) + "\n");
          else output(event.body.text);
        }
        if (event.kind === "turn.ended") {
          if (input.outputFormat === "json")
            output(
              JSON.stringify({
                result: text.join(""),
                stop_reason: event.body.reason,
              }) + "\n",
            );
          return event.body.reason === "end_turn" ? 0 : 1;
        }
        if (event.kind !== "prompt.opened") continue;
        const id = event.body.prompt_id;
        const prompt = details.get(id);
        details.delete(id);
        if (!prompt) continue;
        void answerUnfencedAcpPrompt(
          registration,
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
      }
      signal.throwIfAborted();
      throw new Error("Grok ended without a result.");
    } finally {
      signal.removeEventListener("abort", abort);
    }
  } finally {
    commands.abort();
    await provider.dispose();
    await run?.end();
  }
}

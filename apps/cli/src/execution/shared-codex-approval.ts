import {
  codexApprovalHook,
  codexHookListRefusal,
  type AppServerPromptDetails,
} from "@codecast/provider-adapter";
import { STABLE_ENV_MODE } from "@codecast/snippets/stableContext";
import type { SharedCodexPolicy } from "../codex-app-server";
import type { AppServerThreadEntry } from "../codexTurnRecovery";
import type { SyncService } from "../syncService";
import {
  answerUnfencedCodexPrompt,
  registerUnfencedApproval,
} from "./approval-decision-client";
import { serveSharedCodexHook } from "./approval-hook-server";
import { checkCodexApprovalRules } from "./codex-approval-rules";
import { codexLaunchPolicy } from "./codex-launch-policy";
import {
  checkOwnedProviderSettings,
  resolveOwnedCodexAccount,
} from "./owned-launch-env";
import { ownedProviderEnv } from "./provider-env";

export async function sharedCodexApproval(
  sync: SyncService,
  entryFor: (threadId: string) => AppServerThreadEntry | undefined,
) {
  const scopes = new Map<
    string,
    {
      cwd: string;
      run: Awaited<ReturnType<typeof registerUnfencedApproval>>;
    }
  >();
  const starting = new Map<string, Promise<void>>();
  let boot = crypto.randomUUID();
  const hook = await serveSharedCodexHook((session) => scopes.get(session));
  const accountFor = (cwd: string) =>
    resolveOwnedCodexAccount({
      target: {
        conversationId: "shared-codex",
        epoch: 1,
        projectPath: cwd,
        requestedAgent: "codex",
        transport: "app-server",
      },
    });
  const launchFor = async (cwd: string, threadId?: string) => {
    const account = accountFor(cwd);
    checkOwnedProviderSettings(account, cwd);
    checkCodexApprovalRules(
      cwd,
      account.agent === "codex" ? account.home : undefined,
    );
    return codexLaunchPolicy(sync, account, cwd, {
      conversationId: threadId ? entryFor(threadId)?.conversationId : undefined,
      sessionId: threadId,
    });
  };
  const policy: SharedCodexPolicy = {
    process() {
      boot = crypto.randomUUID();
      return {
        env: ownedProviderEnv("codex", accountFor(process.cwd()), {
          [STABLE_ENV_MODE]: "off",
        }),
        args: ["-c", codexApprovalHook(hook.command)],
      };
    },
    async prepare(cwd, threadId, fork) {
      return (await launchFor(cwd, fork ? undefined : threadId)).config;
    },
    async beforeTurn(cwd, threadId) {
      if (scopes.has(threadId)) return;
      let pending = starting.get(threadId);
      if (!pending) {
        pending = (async () => {
          const entry = entryFor(threadId);
          if (!entry)
            throw new Error("Swarm cannot locate this Codex conversation.");
          const { launch } = await launchFor(cwd, threadId);
          const run = await registerUnfencedApproval(sync, {
            agent: "codex",
            cwd,
            conversation_id: entry.conversationId,
            session_id: threadId,
            unattended: false,
            channel: "structured",
            launch,
            fork: false,
          });
          scopes.set(threadId, { cwd, run });
        })().finally(() => starting.delete(threadId));
        starting.set(threadId, pending);
      }
      await pending;
    },
    hooks: codexHookListRefusal,
    async answer(prompt, context) {
      const scope = scopes.get(context.threadId);
      if (!scope) return { type: "deny" };
      const { method, params, id } = prompt;
      const key =
        method === "item/commandExecution/requestApproval" ||
        method === "item/fileChange/requestApproval"
          ? `codex:${params.threadId}:${params.turnId}:${params.itemId}:${params.approvalId ?? ""}`
          : `codex-rpc:${params.threadId}:${boot}:${id}`;
      const questions = Array.isArray(params.questions) ? params.questions : [];
      const summary = questions.length
        ? questions
            .flatMap((field) =>
              typeof field?.question === "string" ? [field.question] : [],
            )
            .join(" ")
        : ([params.message, params.reason, params.command].find(
            (value) => typeof value === "string",
          ) ?? method);
      const details: AppServerPromptDetails = {
        method,
        params,
        summary: String(summary),
        filePaths: context.paths,
        requestKey: key,
        promptId: `${typeof id}:${id}`,
      };
      return answerUnfencedCodexPrompt(
        scope.run,
        details,
        scope.cwd,
        context.signal,
        context.turnId !== undefined,
      );
    },
  };
  return {
    policy,
    async endAll() {
      const live = [...scopes.values()];
      scopes.clear();
      await Promise.allSettled(live.map(({ run }) => run.end()));
    },
    close: hook.close,
  };
}

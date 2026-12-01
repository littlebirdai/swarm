import { postApprovalDaemon } from "../execution/approval-terminal-client";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type { SdkLaunchSpec } from "./options";
import type { SdkPermissionAnswer, SdkPermissionRequest } from "./protocol";

const unavailable =
  "Swarm could not check the approval policy, so this was not run.";

async function callHook(
  spec: SdkLaunchSpec,
  event: string,
  body: object,
  signal: AbortSignal,
) {
  const key = spec.env.CODECAST_APPROVAL_SDK_KEY;
  if (!key) return null;
  while (!signal.aborted) {
    try {
      const reply = await postApprovalDaemon(
        "sdk-hook",
        { ...body, key, session_id: spec.sessionId, hook_event_name: event },
        AbortSignal.any([signal, AbortSignal.timeout(285_000)]),
      );
      if (!reply.ok) return null;
      const result = (await reply.json()) as Record<string, unknown>;
      if (result.retry === true) continue;
      return result;
    } catch {
      return null;
    }
  }
  return null;
}

export function sdkApprovalHooks(
  spec: SdkLaunchSpec,
): Pick<Options, "hooks" | "onElicitation"> {
  return {
    hooks: {
      PreToolUse: [
        {
          matcher: "*",
          hooks: [
            async (input, toolUseId, { signal }) => {
              const result = await callHook(
                spec,
                "PreToolUse",
                { ...input, tool_use_id: toolUseId },
                signal,
              );
              return (
                (result as Awaited<
                  ReturnType<
                    NonNullable<
                      NonNullable<Options["hooks"]>["PreToolUse"]
                    >[number]["hooks"][number]
                  >
                > | null) ?? {
                  hookSpecificOutput: {
                    hookEventName: "PreToolUse",
                    permissionDecision: "deny",
                    permissionDecisionReason: unavailable,
                  },
                }
              );
            },
          ],
        },
      ],
      PermissionDenied: [
        {
          matcher: "*",
          hooks: [
            async (input, _id, { signal }) =>
              (await callHook(spec, "PermissionDenied", input, signal)) ?? {},
          ],
        },
      ],
      SessionEnd: [
        {
          hooks: [
            async (input, _id, { signal }) => {
              await callHook(spec, "SessionEnd", input, signal);
              return {};
            },
          ],
        },
      ],
    },
    onElicitation: async (request, { signal, requestId }) => {
      const result = await callHook(
        spec,
        "Elicitation",
        { ...request, elicitation_id: requestId },
        signal,
      );
      const output = result?.hookSpecificOutput as
        | { action?: string; content?: Record<string, unknown> }
        | undefined;
      if (output?.action === "accept") {
        const entries = Object.entries(output.content ?? {});
        const valid = (
          value: unknown,
        ): value is string | number | boolean | string[] =>
          typeof value === "string" ||
          typeof value === "number" ||
          typeof value === "boolean" ||
          (Array.isArray(value) &&
            value.every((item) => typeof item === "string"));
        const content = Object.fromEntries(
          entries.flatMap(([key, value]) =>
            valid(value) ? [[key, value] as const] : [],
          ),
        );
        if (Object.keys(content).length === entries.length)
          return { action: "accept", content };
      }
      return { action: output?.action === "cancel" ? "cancel" : "decline" };
    },
  };
}

export async function requestHostedApproval(
  spec: SdkLaunchSpec | undefined,
  request: SdkPermissionRequest,
  signal: AbortSignal,
): Promise<SdkPermissionAnswer> {
  const result =
    spec &&
    (await callHook(
      spec,
      "PermissionRequest",
      {
        tool_name: request.toolName,
        tool_use_id: request.toolUseId,
        tool_input: request.input,
        agent_id: request.agentId,
        message: request.description,
      },
      signal,
    ));
  const output = result?.hookSpecificOutput as
    | { decision?: SdkPermissionAnswer }
    | undefined;
  const answer = output?.decision;
  if (answer?.behavior === "allow")
    return { behavior: "allow", updatedInput: answer.updatedInput };
  return {
    behavior: "deny",
    message:
      answer?.behavior === "deny"
        ? (answer.message ?? unavailable)
        : unavailable,
  };
}

import type { ServerResponse } from "node:http";
import type { SdkLaunchSpec } from "../claudeSdk/options";
import type { SyncService } from "../syncService";
import { approvalHookSignal } from "./approval-hook-server";
import {
  registeredUnfencedApproval,
  registerUnfencedApproval,
  unfencedClaudeHook,
} from "./approval-decision-client";

const hostRuns = new Map<
  string,
  {
    sessionId: string;
    cwd: string;
    run: Awaited<ReturnType<typeof registerUnfencedApproval>>;
  }
>();

export async function prepareSdkApproval(
  sync: SyncService,
  spec: SdkLaunchSpec,
  attached: boolean,
) {
  const id = spec.conversationId;
  if (!id) throw new Error("The approval policy needs a conversation.");
  const key = attached
    ? spec.env.CODECAST_APPROVAL_SDK_KEY
    : crypto.randomUUID();
  if (!key)
    throw new Error(
      "This provider host cannot reconnect to the approval policy.",
    );
  const existing = hostRuns.get(key);
  if (existing) return spec;
  const run =
    registeredUnfencedApproval(id) ??
    (await registerUnfencedApproval(sync, {
      agent: spec.agent ?? "claude",
      cwd: spec.cwd,
      conversation_id: id,
      session_id: spec.sessionId,
      unattended: spec.unattended === true,
      tool_fence: spec.toolFence,
      channel: "structured",
      launch: {},
      fork: false,
    }));
  hostRuns.set(key, { sessionId: spec.sessionId, cwd: spec.cwd, run });
  return {
    ...spec,
    env: {
      ...spec.env,
      CODECAST_APPROVAL_SDK_KEY: key,
      CODECAST_CONVERSATION_ID: id,
      CODECAST_RUN_ID: run.run_id,
    },
  };
}

export async function endSdkApproval(spec: SdkLaunchSpec | undefined) {
  const key = spec?.env.CODECAST_APPROVAL_SDK_KEY;
  if (!key) return;
  const host = hostRuns.get(key);
  if (!host) return;
  hostRuns.delete(key);
  await host.run.end();
}

export async function serveSdkApproval(body: string, response: ServerResponse) {
  try {
    const input = JSON.parse(body);
    const host =
      typeof input.key === "string" ? hostRuns.get(input.key) : undefined;
    if (!host || host.sessionId !== input.session_id) {
      response.writeHead(403).end();
      return;
    }
    const result = await unfencedClaudeHook(
      host.run,
      input,
      { cwd: host.cwd },
      approvalHookSignal(response),
    );
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(result));
    if (input.hook_event_name === "SessionEnd") hostRuns.delete(input.key);
  } catch {
    response.writeHead(400).end();
  }
}

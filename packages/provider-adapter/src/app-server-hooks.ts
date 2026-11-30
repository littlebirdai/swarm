import * as Effect from "effect/Effect";
import type { AdapterError } from "./provider-process";
import { createHash } from "node:crypto";
import * as Schema from "effect/Schema";

const hookKey = "/<session-flags>/config.toml:pre_tool_use:0:0";

export const HooksList = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      cwd: Schema.String,
      hooks: Schema.Array(
        Schema.Struct({
          key: Schema.String,
          eventName: Schema.String,
          sourcePath: Schema.String,
          trustStatus: Schema.String,
          enabled: Schema.Boolean,
        }),
      ),
      errors: Schema.Array(Schema.Unknown),
    }),
  ),
});

export function codexApprovalHook(command: string): string {
  const hook = { async: false, command, timeout: 60, type: "command" };
  const body = JSON.stringify({
    event_name: "pre_tool_use",
    hooks: [hook],
    matcher: "*",
  });
  const hash = `sha256:${createHash("sha256").update(body).digest("hex")}`;
  const state = `{${JSON.stringify(hookKey)}={trusted_hash=${JSON.stringify(hash)}}}`;
  const hookConfig = `{matcher="*",hooks=[{type="command",command=${JSON.stringify(command)},timeout=60}]}`;
  return `hooks={PreToolUse=[${hookConfig}],state=${state}}`;
}

export function approvalHookRefusal(
  report: typeof HooksList.Type,
  cwd: string,
  requiresSwarmHook: boolean,
): string | undefined {
  const entry = report.data.find((item) => item.cwd === cwd);
  if (!entry || entry.errors.length)
    return "Swarm could not check the Codex hooks for this folder.";
  const foreign = entry.hooks.find(
    (hook) => hook.eventName === "permissionRequest",
  );
  if (foreign) {
    return `A Codex PermissionRequest hook in ${foreign.sourcePath} could approve calls without asking you, so Swarm will not run Codex here.`;
  }
  if (
    requiresSwarmHook &&
    !entry.hooks.some(
      (hook) =>
        hook.key === hookKey && hook.trustStatus === "trusted" && hook.enabled,
    )
  ) {
    return "Codex did not load the trusted Swarm approval hook.";
  }
}

export function codexHookListRefusal(report: unknown, cwd: string) {
  const parsed = Schema.decodeUnknownOption(HooksList)(report);
  return parsed._tag === "None"
    ? "Swarm could not check the Codex hooks for this folder."
    : approvalHookRefusal(parsed.value, cwd, true);
}

export const inspectApprovalHooks = Effect.fn(
  "app-server.check-approval-hooks",
)(function* (
  roundTrip: (
    method: string,
    params: object,
  ) => Effect.Effect<unknown, AdapterError>,
  cwd: string,
  requiresSwarmHook: boolean,
) {
  const checked = yield* Effect.result(
    roundTrip("hooks/list", { cwds: [cwd] }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(HooksList)),
    ),
  );
  return checked._tag === "Failure"
    ? "Swarm could not check the Codex hooks for this folder."
    : approvalHookRefusal(checked.success, cwd, requiresSwarmHook);
});

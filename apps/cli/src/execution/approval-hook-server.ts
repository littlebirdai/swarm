import { randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { StartSpec } from "@codecast/provider-contract";
import type { SyncService } from "../syncService";
import {
  claudeHookDecision,
  codexHookDecision,
  fencedApprovalDecision,
  registerUnfencedApproval,
  unfencedClaudeHook,
} from "./approval-decision-client";

const blocked = {
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason:
      "Swarm could not check the approval policy, so this was not run.",
  },
};
const deniedOutput = JSON.stringify(blocked);

async function readHook(
  req: IncomingMessage,
): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const value of req) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    size += chunk.length;
    if (size > 128_000)
      throw new Error("Approval hook input exceeds its limit");
    chunks.push(chunk);
  }
  const input: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("Invalid approval hook input");
  return input as Record<string, unknown>;
}

function reply(res: ServerResponse, answer: object) {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(answer));
}

export async function serveOwnedApprovalHook(
  agent: "codex" | "claude",
  sync: SyncService,
  spec: StartSpec,
  runningThread: () => string | undefined,
  fencingToken: () => string | undefined,
) {
  return servePreToolHook(async (input) => {
    const checkpoint = runningThread();
    const token = fencingToken();
    if (!checkpoint || !token || input.session_id !== checkpoint)
      return blocked;
    const run = { ...spec, fencing_token: token };
    if (agent === "claude") {
      const decision = await claudeHookDecision(sync, run, input);
      if (decision.outcome === "defer") return {};
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: decision.outcome,
          ...("message" in decision && {
            permissionDecisionReason: decision.message,
          }),
        },
      };
    }
    return codexHookOutput(
      await codexHookDecision(
        fencedApprovalDecision(sync, run),
        spec.cwd,
        input,
      ),
    );
  });
}

function codexHookOutput(message: string | undefined) {
  return message
    ? {
        hookSpecificOutput: {
          ...blocked.hookSpecificOutput,
          permissionDecisionReason: message,
        },
      }
    : {};
}

export function serveUnfencedCodexHook(
  cwd: string,
  session: () => string | undefined,
  run: () => Awaited<ReturnType<typeof registerUnfencedApproval>> | undefined,
) {
  return servePreToolHook(async (input) => {
    const registration = run();
    const expected = session();
    if (!registration || !expected || input.session_id !== expected)
      return blocked;
    return codexHookOutput(
      await codexHookDecision(registration.decide, cwd, input),
    );
  });
}

export function serveSharedCodexHook(
  scope: (session: string) =>
    | {
        cwd: string;
        run: Awaited<ReturnType<typeof registerUnfencedApproval>>;
      }
    | undefined,
) {
  return servePreToolHook(async (input) => {
    const binding =
      typeof input.session_id === "string"
        ? scope(input.session_id)
        : undefined;
    if (!binding) return blocked;
    return codexHookOutput(
      await codexHookDecision(binding.run.decide, binding.cwd, input),
    );
  });
}

async function servePreToolHook(
  hook: (input: Record<string, unknown>) => Promise<object>,
) {
  const route = `/${randomUUID()}`;
  const server = createServer(async (req, res) => {
    if (req.url !== route || req.method !== "POST") {
      res.writeHead(404).end();
      return;
    }
    try {
      reply(res, await hook(await readHook(req)));
    } catch {
      reply(res, blocked);
    }
  });
  server.requestTimeout = 45_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  server.unref();
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}${route}`;
  return {
    command: `curl -fsS --noproxy '*' --connect-timeout 2 --max-time 38 --data-binary @- '${url}' || printf '%s' '${deniedOutput}'`,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

export function approvalHookSignal(response: ServerResponse) {
  const disconnect = new AbortController();
  response.once("close", () => {
    if (!response.writableEnded) disconnect.abort();
  });
  return AbortSignal.any([disconnect.signal, AbortSignal.timeout(260_000)]);
}

export async function serveUnfencedClaudeHook(
  run: Awaited<ReturnType<typeof registerUnfencedApproval>>,
  workspace: { cwd: string; gitRoot?: string },
  providerSession: string,
) {
  const route = `/${randomUUID()}`;
  const server = createServer(async (req, res) => {
    if (req.url !== route || req.method !== "POST") {
      res.writeHead(404).end();
      return;
    }
    try {
      const input = await readHook(req);
      if (input.session_id !== providerSession) return reply(res, blocked);
      const fallbackId = req.headers["x-codecast-elicitation-id"];
      if (
        input.hook_event_name === "Elicitation" &&
        typeof input.elicitation_id !== "string" &&
        typeof fallbackId === "string" &&
        /^[0-9a-f-]{36}$/i.test(fallbackId)
      )
        input.elicitation_id = fallbackId;
      const result = await unfencedClaudeHook(
        run,
        input,
        workspace,
        approvalHookSignal(res),
      );
      reply(res, result);
      if (input.hook_event_name === "SessionEnd") server.close();
    } catch {
      reply(res, blocked);
    }
  });
  server.requestTimeout = 285_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  server.unref();
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}${route}`;

  const invoke = (time: number, header = "") =>
    `curl -fsS --noproxy '*' --connect-timeout 2 --max-time ${time} ${header} --data-binary @- '${url}'`;
  const fallback = (output: object) =>
    `printf '%s' '${JSON.stringify(output)}'`;
  const wait = (closed: object, header?: string) =>
    `packet="$(cat)"; while :; do result="$(printf '%s' "$packet" | ${invoke(290, header)})" || { ${fallback(closed)}; exit 0; }; [ "$result" = '{"retry":true}' ] || { printf '%s' "$result"; exit 0; }; done`;
  return {
    url,
    preCheck: `${invoke(38)} || ${fallback(blocked)}`,
    permission: wait({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: {
          behavior: "deny",
          message:
            "Swarm could not check the approval policy, so this was not run.",
        },
      },
    }),
    elicitation: `request_id="$(uuidgen 2>/dev/null || cat /proc/sys/kernel/random/uuid)"; ${wait(
      {
        hookSpecificOutput: { hookEventName: "Elicitation", action: "decline" },
      },
      '-H "x-codecast-elicitation-id: $request_id"',
    )}`,
    refused: `${invoke(38)} || printf '{}'`,
    end: `${invoke(38)} || true`,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

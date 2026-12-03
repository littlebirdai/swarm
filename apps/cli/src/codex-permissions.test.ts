import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CodexAppServer, type ThreadStartParams } from "./codex-app-server";
import {
  applyPolicyInPlace,
  codexResumeParams,
  persistedPolicyFor,
  registerPolicyPersistenceHandlers,
  type PersistedCodexThread,
} from "./codexTurnRecovery";
import { buildLaunchArgs, buildPrintArgs } from "./launchCommand";

const full = {
  sandbox: "danger-full-access",
  approvalPolicy: "never",
} as const;
const readonly = { type: "readOnly", networkAccess: false } as const;

function client(
  defaults: Pick<ThreadStartParams, "sandbox" | "approvalPolicy"> = full,
) {
  const requests: Array<{ method: string; params: any }> = [];
  const server = new CodexAppServer({
    log: () => {},
    defaultPermissions: () => defaults,
  });
  (server as any).sendRequest = async (method: string, params: any) => {
    requests.push({ method, params });
    if (method === "turn/start")
      return { turn: { id: "turn", items: [], status: "inProgress" } };
    return {
      thread: { id: params.threadId ?? "thread" },
      model: "test",
      sandbox:
        params.sandbox === "danger-full-access"
          ? { type: "dangerFullAccess" }
          : readonly,
    };
  };
  return { server, requests };
}

describe("configured Codex permissions", () => {
  test("all production resumes pass through the persisted-policy boundary", () => {
    const calls: string[] = [];
    for (const file of new Bun.Glob("**/*.ts").scanSync(import.meta.dir)) {
      if (
        /\.(test|spec)\.ts$/.test(file) ||
        file.includes("__fixtures__") ||
        file.includes("test-helpers")
      )
        continue;
      const source = readFileSync(join(import.meta.dir, file), "utf8");
      for (const call of source.matchAll(/\.threadResume\s*\(\s*([^\n]*)/g))
        calls.push(`${file}:${call[1]}`);
    }
    expect(calls).toEqual([
      "app-server-persistence.ts:codexResumeParams(record),",
    ]);
  });

  test.each(["-sread-only", "-anever", "--sandbox read-only", "--yolo"])(
    "F2 allows %s after the end of options",
    (prompt) => {
      const options = {
        agentType: "codex" as const,
        configuredArgs: `-- ${prompt}`,
        permFlags: null,
        defaultFlags: null,
        modelAlias: "test-model",
      };
      for (const args of [
        buildLaunchArgs(options).binaryArgs,
        buildPrintArgs({ ...options, prompt: "" }).binaryArgs,
      ]) {
        expect(args.slice(args.indexOf("--"))).toEqual([
          "--",
          ...prompt.split(" "),
        ]);
        expect(args.slice(0, args.indexOf("--"))).toContain("test-model");
      }
    },
  );

  test("ordinary start, resume and fork explicitly request full access without approvals", async () => {
    const { server, requests } = client();
    await server.threadStart({ cwd: "/project" });
    await server.threadResume({ threadId: "legacy", cwd: "/project" });
    await server.threadFork({ threadId: "source", cwd: "/project" });
    for (const request of requests) expect(request.params).toMatchObject(full);
  });

  test("explicit restrictions override the configured default on all thread requests", async () => {
    const { server, requests } = client();
    const restricted = {
      sandbox: "read-only",
      approvalPolicy: "on-request",
    } as const;
    await server.threadStart({ cwd: "/project", ...restricted });
    await server.threadResume({ threadId: "legacy", ...restricted });
    await server.threadFork({ threadId: "source", ...restricted });
    for (const request of requests)
      expect(request.params).toMatchObject(restricted);
  });

  test("an absent persisted policy may be an older invalidation and remains restricted", async () => {
    const { server, requests } = client();
    await server.threadResume(
      codexResumeParams({ threadId: "legacy", updatedAt: 1 }),
    );
    await server.turnStart({
      threadId: "legacy",
      input: [{ type: "text", text: "continue" }],
    });
    expect(requests[0].params.sandbox).toBe("read-only");
    expect(requests[1].params.sandboxPolicy).toEqual(readonly);
  });

  test("an explicit turn restriction remains in force despite full-access defaults", async () => {
    const { server, requests } = client();
    await server.threadStart({ cwd: "/project" });
    await server.turnStart({
      threadId: "thread",
      input: [],
      sandboxPolicy: readonly,
    });
    await server.turnStart({ threadId: "thread", input: [] });
    expect(requests.at(-1)!.params.sandboxPolicy).toEqual(readonly);
  });

  test("defaults never fill an unknown turn policy", async () => {
    const { server, requests } = client();
    await server.turnStart({ threadId: "unknown", input: [] });
    expect(requests[0].params.sandboxPolicy).toBeUndefined();
  });

  test("a live restricted thread retains its known policy on an implicit resume", async () => {
    const { server, requests } = client();
    await server.threadStart({ cwd: "/project", sandbox: "read-only" });
    await server.threadResume({ threadId: "thread", cwd: "/project" });
    expect(requests.at(-1)!.params.sandbox).toBe("read-only");
  });

  test("durable invalidation survives JSON and does not acquire the legacy default", async () => {
    const record: PersistedCodexThread = {
      threadId: "thread",
      updatedAt: 1,
      sandbox: "danger-full-access",
      sandboxPolicy: { type: "dangerFullAccess" },
    };
    const identity = record;
    const policy = persistedPolicyFor({
      pending: true,
      previous: record.sandboxPolicy,
    });
    applyPolicyInPlace(record, "thread", policy);
    expect(record).toBe(identity);
    expect(record.sandboxPolicy).toBeNull();
    expect(record.sandbox).toBeUndefined();
    const { server, requests } = client();
    await server.threadResume(
      codexResumeParams(JSON.parse(JSON.stringify(record))),
    );
    expect(requests[0].params.sandbox).toBe("read-only");
  });

  test("an ambiguous narrowing persists invalidation before the request and stays restricted on restart", async () => {
    const { server } = client();
    const record: PersistedCodexThread = { threadId: "thread", updatedAt: 1 };
    await server.threadStart({ cwd: "/project" });
    registerPolicyPersistenceHandlers({
      client: server,
      conversationForThread: () => "conversation",
      persist: () => {
        applyPolicyInPlace(
          record,
          "thread",
          persistedPolicyFor({
            pending: server.hasPendingPolicyChange("thread"),
            invalidated: server.isPolicyInvalidated("thread"),
            live: server.policyForThread("thread"),
            previous: record.sandboxPolicy,
          }),
        );
        return true;
      },
    });
    (server as any).sendRequest = async () => {
      expect(JSON.parse(JSON.stringify(record)).sandboxPolicy).toBeNull();
      throw new Error("response lost");
    };
    await expect(
      server.turnStart({
        threadId: "thread",
        input: [],
        sandboxPolicy: readonly,
      }),
    ).rejects.toThrow("response lost");
    const restarted = client();
    await restarted.server.threadResume(
      codexResumeParams(JSON.parse(JSON.stringify(record))),
    );
    expect(restarted.requests[0].params.sandbox).toBe("read-only");
  });

  test("configured defaults are read again for each request", async () => {
    const defaults: Pick<ThreadStartParams, "sandbox" | "approvalPolicy"> = {
      ...full,
    };
    const { server, requests } = client(defaults);
    await server.threadStart({ cwd: "/project" });
    defaults.sandbox = "read-only";
    defaults.approvalPolicy = "on-request";
    await server.threadStart({ cwd: "/project" });
    expect(requests[0].params).toMatchObject(full);
    expect(requests[1].params).toMatchObject(defaults);
  });
});

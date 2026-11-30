import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const codex = Bun.which("codex");

for (const optIn of [true, false])
  test.skipIf(!codex)(
    `E1 native Codex X13 refreshes fixture auth and requests attestation only with opt-in ${optIn}`,
    async () => {
      const root = mkdtempSync(join(tmpdir(), "codex-native-auth-"));
      let modelCalls = 0;
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
          if (new URL(request.url).pathname === "/v1/responses") modelCalls++;
          return Response.json(
            {
              error: {
                type: "invalid_request_error",
                message: "offline auth fixture",
              },
            },
            { status: 401 },
          );
        },
      });
      writeFileSync(
        join(root, "config.toml"),
        `model = "gpt-5.4"
model_provider = "fixture"
[model_providers.fixture]
name = "Offline 401 fixture"
base_url = "http://127.0.0.1:${server.port}/v1"
wire_api = "responses"
supports_websockets = false
requires_openai_auth = true
`,
      );
      const child = spawn(codex!, ["app-server"], {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          CODEX_HOME: root,
          HTTP_PROXY: String(server.url),
          HTTPS_PROXY: String(server.url),
          ALL_PROXY: String(server.url),
          NO_PROXY: "127.0.0.1,localhost",
        },
        stdio: ["pipe", "pipe", "ignore"],
      });
      const lines = createInterface({ input: child.stdout });
      const closed = Promise.withResolvers<void>();
      child.once("close", () => closed.resolve());
      const timeout = setTimeout(() => child.kill(), 8_000);
      const send = (frame: object) =>
        child.stdin.write(JSON.stringify(frame) + "\n");
      const encode = (value: object) =>
        Buffer.from(JSON.stringify(value)).toString("base64url");
      const claims = {
        exp: Math.floor(Date.now() / 1000) + 3600,
        email: "fixture@example.test",
        "https://api.openai.com/auth": {
          chatgpt_account_id: "fixture",
          chatgpt_plan_type: "free",
        },
      };
      const token = `${encode({ alg: "none" })}.${encode(claims)}.fixture`;
      let attested = false;
      let refreshed = false;
      try {
        send({
          id: 1,
          method: "initialize",
          params: {
            clientInfo: { name: "native-approval-fixture", version: "1.0.0" },
            capabilities: {
              experimentalApi: true,
              ...(optIn && { requestAttestation: true }),
            },
          },
        });
        for await (const line of lines) {
          const frame = JSON.parse(line);
          if (!frame.method && frame.error)
            throw new Error(frame.error.message);
          if (!frame.method && frame.id === 1) {
            send({ method: "initialized" });
            send({
              id: 2,
              method: "account/login/start",
              params: {
                type: "chatgptAuthTokens",
                accessToken: token,
                chatgptAccountId: "fixture",
                chatgptPlanType: "free",
              },
            });
          }
          if (!frame.method && frame.id === 2)
            send({ id: 3, method: "thread/start", params: { cwd: root } });
          if (!frame.method && frame.id === 3)
            send({
              id: 4,
              method: "turn/start",
              params: {
                threadId: frame.result.thread.id,
                input: [
                  {
                    type: "text",
                    text: "Run the offline authentication fixture",
                  },
                ],
              },
            });
          if (frame.method === "attestation/generate") {
            attested = true;
            send({
              id: frame.id,
              result: { token: "local-fixture-attestation" },
            });
          }
          if (frame.method === "account/chatgptAuthTokens/refresh") {
            refreshed ||= modelCalls > 0;
            send({
              id: frame.id,
              error: { code: -32603, message: "offline fixture" },
            });
            if (refreshed) break;
          }
        }
        expect(modelCalls).toBeGreaterThan(0);
        expect(refreshed).toBe(true);
        expect(attested).toBe(optIn);
      } finally {
        clearTimeout(timeout);
        lines.close();
        child.stdin.end();
        child.kill();
        await closed.promise;
        server.stop(true);
        rmSync(root, { recursive: true, force: true });
      }
    },
    12_000,
  );

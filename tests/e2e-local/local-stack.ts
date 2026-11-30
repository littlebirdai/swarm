import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const SERVER_DIR = join(REPO_ROOT, "apps/server");
const SERVER_ENV_LOCAL = join(SERVER_DIR, ".env.local");
const CLI_ENTRY = join(REPO_ROOT, "apps/cli/src/index.ts");
const DEVICE_MODULE = join(REPO_ROOT, "apps/cli/src/remote/device.ts");
const FAKE_CLAUDE = join(
  REPO_ROOT,
  "apps/cli/src/test-helpers/fake-owned-claude.ts",
);
const FAKE_CODEX = join(
  REPO_ROOT,
  "tests/codex-driver-parity/fake-app-server.ts",
);

export interface LocalE2eStack {
  client: ConvexHttpClient;
  convexUrl: string;
  siteUrl: string;
  userId: string;
  deviceId: string;
  apiToken: string;
  email: string;
  tempDir: string;
  workspaceDir: string;
  configDir: string;
  fakeClaudeDir: string;
  fakeCodexDir: string;
  daemonLogPath: string;
  convexLogPath: string;
  stop: () => Promise<void>;
}

function generateAuthKeys(): { jwtPrivateKey: string; jwks: string } {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const jwtPrivateKey = privateKey
    .export({ type: "pkcs8", format: "pem" })
    .toString()
    .trimEnd()
    .replace(/\n/g, " ");
  const publicJwk = publicKey.export({ format: "jwk" });
  const jwks = JSON.stringify({ keys: [{ use: "sig", ...publicJwk }] });
  return { jwtPrivateKey, jwks };
}

function cleanConvexEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.CONVEX_DEPLOYMENT;
  delete env.CONVEX_DEPLOY_KEY;
  delete env.CONVEX_URL;
  delete env.CONVEX_SITE_URL;
  env.CONVEX_AGENT_MODE = "anonymous";
  return env;
}

function parseEnvFile(content: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const rest = line.slice(eq + 1).trim();
    const commentAt = rest.indexOf(" #");
    values[key] = (commentAt === -1 ? rest : rest.slice(0, commentAt)).trim();
  }
  return values;
}

function assertLocalEnv(envPath: string): {
  convexUrl: string;
  siteUrl: string;
} {
  if (!existsSync(envPath)) {
    throw new Error(`Expected local Convex env file at ${envPath}`);
  }
  const parsed = parseEnvFile(readFileSync(envPath, "utf8"));
  const deployment = parsed.CONVEX_DEPLOYMENT ?? "";
  const convexUrl = parsed.CONVEX_URL ?? "";
  if (!deployment.startsWith("anonymous:")) {
    throw new Error(
      `Refusing to use non-anonymous deployment: ${deployment || "(missing)"}`,
    );
  }
  if (
    !convexUrl.startsWith("http://127.0.0.1:") &&
    !convexUrl.startsWith("http://localhost:")
  ) {
    throw new Error(`Refusing to use non-local CONVEX_URL: ${convexUrl}`);
  }
  const url = new URL(convexUrl);
  const sitePort = Number(url.port) + 1;
  const siteUrl =
    parsed.CONVEX_SITE_URL || `${url.protocol}//${url.hostname}:${sitePort}`;
  return { convexUrl, siteUrl };
}

function killProcessGroup(
  child: ChildProcess | null,
  signal: NodeJS.Signals,
): void {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {}
  }
}

async function stopChild(child: ChildProcess | null): Promise<void> {
  if (!child?.pid || child.exitCode !== null) return;
  const exited = new Promise<void>((done) => {
    child.once("exit", () => done());
  });
  killProcessGroup(child, "SIGTERM");
  await Promise.race([exited, Bun.sleep(4_000)]);
  if (child.exitCode === null) {
    killProcessGroup(child, "SIGKILL");
    await Promise.race([exited, Bun.sleep(2_000)]);
  }
}

function setLocalConvexEnvVar(
  key: string,
  value: string,
  env: NodeJS.ProcessEnv,
): void {
  const result = spawnSync("bunx", ["convex", "env", "set", "--", key, value], {
    cwd: SERVER_DIR,
    env,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(
      `convex env set ${key} failed (${result.status}): ${result.stderr || result.stdout}`,
    );
  }
}

function writeBinShims(binDir: string): void {
  const claudeShim = join(binDir, "claude");
  writeFileSync(
    claudeShim,
    `#!/bin/sh\nexec bun ${JSON.stringify(FAKE_CLAUDE)} "$@"\n`,
  );
  chmodSync(claudeShim, 0o755);

  const codexShim = join(binDir, "codex");
  writeFileSync(
    codexShim,
    [
      "#!/bin/sh",
      'if [ "$1" = "--version" ]; then',
      '  echo "codex-cli 0.153.4"',
      "  exit 0",
      "fi",
      'if [ "$1" = "app-server" ]; then',
      `  exec bun ${JSON.stringify(FAKE_CODEX)} "$FAKE_CODEX_DIR" "e2e-codex"`,
      "fi",
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(codexShim, 0o755);
}

function computeIsolatedDeviceId(daemonEnv: NodeJS.ProcessEnv): string {
  const result = spawnSync(
    "bun",
    [
      "-e",
      `import { deviceId } from ${JSON.stringify(DEVICE_MODULE)}; process.stdout.write(deviceId());`,
    ],
    {
      cwd: REPO_ROOT,
      env: daemonEnv,
      encoding: "utf8",
    },
  );
  if (result.status !== 0 || !result.stdout.trim()) {
    throw new Error(
      `Failed to compute isolated deviceId: ${result.stderr || result.stdout}`,
    );
  }
  return result.stdout.trim();
}

export async function waitUntil<T>(
  check: () => Promise<T | null | undefined | false>,
  opts: { timeoutMs?: number; intervalMs?: number; label: string },
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const intervalMs = opts.intervalMs ?? 250;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await Bun.sleep(intervalMs);
  }
  const detail =
    lastError instanceof Error
      ? ` (last error: ${lastError.message})`
      : lastError
        ? ` (last error: ${String(lastError)})`
        : "";
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${opts.label}${detail}`,
  );
}

export async function startLocalE2eStack(): Promise<LocalE2eStack> {
  const tempDir = mkdtempSync(join(tmpdir(), "swarm-e2e-local-"));
  const homeDir = join(tempDir, "home");
  const configDir = join(tempDir, "codecast");
  const fakeClaudeDir = join(tempDir, "fake-claude");
  const fakeCodexDir = join(tempDir, "fake-codex");
  const tmuxTmpDir = join(tempDir, "tmux");
  const workspaceDir = join(tempDir, "workspace");
  const binDir = join(tempDir, "bin");
  const daemonLogPath = join(tempDir, "daemon.log");
  const convexLogPath = join(tempDir, "convex.log");

  for (const dir of [
    homeDir,
    configDir,
    fakeClaudeDir,
    fakeCodexDir,
    tmuxTmpDir,
    workspaceDir,
    binDir,
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  const previousEnvLocal = existsSync(SERVER_ENV_LOCAL)
    ? readFileSync(SERVER_ENV_LOCAL, "utf8")
    : null;
  if (previousEnvLocal !== null) {
    rmSync(SERVER_ENV_LOCAL, { force: true });
  }

  let convexChild: ChildProcess | null = null;
  let daemonChild: ChildProcess | null = null;
  let stopped = false;

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await stopChild(daemonChild);
    await stopChild(convexChild);
    if (previousEnvLocal !== null) {
      writeFileSync(SERVER_ENV_LOCAL, previousEnvLocal, "utf8");
    } else if (existsSync(SERVER_ENV_LOCAL)) {
      rmSync(SERVER_ENV_LOCAL, { force: true });
    }
    rmSync(tempDir, { recursive: true, force: true });
  };

  try {
    const convexEnv = cleanConvexEnv();
    const convexLog = createWriteStream(convexLogPath, { flags: "a" });
    convexChild = spawn(
      "bunx",
      ["convex", "dev", "--typecheck=disable", "--codegen=disable"],
      {
        cwd: SERVER_DIR,
        env: convexEnv,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let convexReady = false;
    let convexExited: number | null = null;
    const onConvexChunk = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      convexLog.write(text);
      if (text.includes("Convex functions ready!")) {
        convexReady = true;
      }
    };
    convexChild.stdout?.on("data", onConvexChunk);
    convexChild.stderr?.on("data", onConvexChunk);
    convexChild.once("exit", (code) => {
      convexExited = code ?? 1;
      convexLog.end();
    });

    await waitUntil(
      async () => {
        if (convexExited !== null) {
          throw new Error(
            `Local Convex exited early (${convexExited}). Log: ${convexLogPath}`,
          );
        }
        return convexReady && existsSync(SERVER_ENV_LOCAL);
      },
      { timeoutMs: 60_000, intervalMs: 250, label: "local Convex backend" },
    );

    const { convexUrl, siteUrl } = assertLocalEnv(SERVER_ENV_LOCAL);
    const { jwtPrivateKey, jwks } = generateAuthKeys();
    setLocalConvexEnvVar("JWT_PRIVATE_KEY", jwtPrivateKey, convexEnv);
    setLocalConvexEnvVar("JWKS", jwks, convexEnv);
    setLocalConvexEnvVar("SITE_URL", "http://127.0.0.1:3200", convexEnv);

    const client = new ConvexHttpClient(convexUrl);
    const email = `e2e-${randomUUID().slice(0, 8)}@local.test`;
    const password = `SwarmLocal!${randomUUID().slice(0, 12)}`;
    const signIn = makeFunctionReference<
      "action",
      { provider: string; params: Record<string, string> },
      { tokens?: { token: string; refreshToken: string } }
    >("auth:signIn");
    const authResult = await client.action(signIn, {
      provider: "password",
      params: { email, password, flow: "signUp" },
    });
    const sessionJwt = authResult?.tokens?.token;
    if (!sessionJwt) {
      throw new Error("Password sign-up did not return a session token");
    }
    client.setAuth(sessionJwt);

    writeBinShims(binDir);
    const daemonEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: homeDir,
      CODECAST_DIR: configDir,
      CLAUDE_CONFIG_DIR: fakeClaudeDir,
      FAKE_CLAUDE_DIR: fakeClaudeDir,
      FAKE_CODEX_DIR: fakeCodexDir,
      TMUX_TMPDIR: tmuxTmpDir,
      CONVEX_SITE_URL: siteUrl,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
    };
    delete daemonEnv.CONVEX_DEPLOYMENT;
    delete daemonEnv.CONVEX_DEPLOY_KEY;

    const deviceId = computeIsolatedDeviceId(daemonEnv);
    const createToken = makeFunctionReference<
      "mutation",
      { name: string; device_id?: string },
      { token: string; userId: string }
    >("apiTokens:createToken");
    const minted = await client.mutation(createToken, {
      name: "e2e-local",
      device_id: deviceId,
    });

    writeFileSync(
      join(configDir, "config.json"),
      JSON.stringify(
        {
          auth_token: minted.token,
          user_id: minted.userId,
          convex_url: convexUrl,
          convex_site_url: siteUrl,
        },
        null,
        2,
      ) + "\n",
    );

    const daemonLog = createWriteStream(daemonLogPath, { flags: "a" });
    daemonChild = spawn("bun", [CLI_ENTRY, "_daemon"], {
      cwd: workspaceDir,
      env: daemonEnv,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    daemonChild.stdout?.pipe(daemonLog);
    daemonChild.stderr?.pipe(daemonLog);
    daemonChild.once("exit", () => {
      daemonLog.end();
    });

    return {
      client,
      convexUrl,
      siteUrl,
      userId: minted.userId,
      deviceId,
      apiToken: `${minted.token}.${deviceId}`,
      email,
      tempDir,
      workspaceDir,
      configDir,
      fakeClaudeDir,
      fakeCodexDir,
      daemonLogPath,
      convexLogPath,
      stop,
    };
  } catch (err) {
    await stop();
    throw err;
  }
}

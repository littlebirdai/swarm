import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import {
  chmodSync,
  cpSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { buildIsolatedDaemonEnv } from "./isolated-daemon-env.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const SERVER_DIR = join(REPO_ROOT, "apps/server");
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

const FORBIDDEN_DEPLOYMENT_VARS = [
  "CONVEX_SELF_HOSTED_URL",
  "CONVEX_SELF_HOSTED_ADMIN_KEY",
  "CONVEX_DEPLOY_KEY",
] as const;

const STRIPPED_CONVEX_VARS = [
  ...FORBIDDEN_DEPLOYMENT_VARS,
  "CONVEX_DEPLOYMENT",
  "CONVEX_URL",
  "CONVEX_SITE_URL",
] as const;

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

export interface StartLocalE2eOptions {
  callerEnv?: NodeJS.ProcessEnv;
  serverDir?: string;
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

export function parseEnvFile(content: string): Record<string, string> {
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

function findNonLocalDeploymentReason(
  values: Record<string, string | undefined>,
  source: string,
): string | null {
  for (const key of FORBIDDEN_DEPLOYMENT_VARS) {
    if (values[key]?.trim()) {
      return `Refusing to start local E2E harness: ${key} is set in ${source}`;
    }
  }
  const deployment = values.CONVEX_DEPLOYMENT?.trim();
  if (deployment && !deployment.startsWith("anonymous:")) {
    return `Refusing to start local E2E harness: non-anonymous CONVEX_DEPLOYMENT (${deployment}) is set in ${source}`;
  }
  return null;
}

export function assertSafeToStartLocalConvex(
  callerEnv: NodeJS.ProcessEnv = process.env,
  serverDir: string = SERVER_DIR,
): void {
  const envProblem = findNonLocalDeploymentReason(callerEnv, "environment");
  if (envProblem) throw new Error(envProblem);
  for (const name of [".env", ".env.local"]) {
    const filePath = join(serverDir, name);
    if (!existsSync(filePath)) continue;
    const parsed = parseEnvFile(readFileSync(filePath, "utf8"));
    const fileProblem = findNonLocalDeploymentReason(parsed, filePath);
    if (fileProblem) throw new Error(fileProblem);
  }
}

export function cleanConvexEnv(
  callerEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...callerEnv };
  for (const key of STRIPPED_CONVEX_VARS) {
    delete env[key];
  }
  env.CONVEX_AGENT_MODE = "anonymous";
  return env;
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

function killPidFile(pidFile: string, signal: NodeJS.Signals): void {
  try {
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    if (Number.isInteger(pid) && pid > 0) process.kill(pid, signal);
  } catch {}
}

export function runCleanupSteps(steps: Array<() => void>): unknown[] {
  const errors: unknown[] = [];
  for (const step of steps) {
    try {
      step();
    } catch (err) {
      errors.push(err);
    }
  }
  return errors;
}

function moveDir(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch {
    cpSync(from, to, { recursive: true });
    rmSync(from, { recursive: true, force: true });
  }
}

function logTail(filePath: string): string {
  try {
    return readFileSync(filePath, "utf8").slice(-2000).trim();
  } catch {
    return "";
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

async function daemonOffersOwnedClaude(
  deviceId: string,
  envFilePath: string,
  env: NodeJS.ProcessEnv,
  serverDir: string,
): Promise<boolean> {
  const proc = Bun.spawn(
    [
      "bunx",
      "convex",
      "data",
      "execution_daemon_boots",
      "--format",
      "jsonLines",
      "--env-file",
      envFilePath,
    ],
    { cwd: serverDir, env, stdout: "pipe", stderr: "ignore" },
  );
  const timer = setTimeout(() => proc.kill("SIGKILL"), 10_000);
  let output: string;
  try {
    output = await new Response(proc.stdout).text();
    if ((await proc.exited) !== 0) return false;
  } finally {
    clearTimeout(timer);
  }
  return output
    .split("\n")
    .filter((line) => line.trim().startsWith("{"))
    .map(
      (line) =>
        JSON.parse(line) as {
          owner_device_id?: string;
          agent_statuses?: Array<{ agent: string; status: string }>;
        },
    )
    .some(
      (boot) =>
        boot.owner_device_id === deviceId &&
        Boolean(
          boot.agent_statuses?.some(
            (entry) => entry.agent === "claude" && entry.status === "owned",
          ),
        ),
    );
}

function setLocalConvexEnvVar(
  key: string,
  value: string,
  envFilePath: string,
  env: NodeJS.ProcessEnv,
  serverDir: string,
): void {
  const result = spawnSync(
    "bunx",
    ["convex", "env", "set", "--env-file", envFilePath, "--", key, value],
    {
      cwd: serverDir,
      env,
      encoding: "utf8",
    },
  );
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

function writeFakeClaudeLogin(homeDir: string): void {
  const claudeDir = join(homeDir, ".claude");
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(
    join(claudeDir, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: {
        accessToken: `e2e-access-${randomUUID()}`,
        refreshToken: `e2e-refresh-${randomUUID()}`,
        expiresAt: Date.now() + 24 * 60 * 60 * 1000,
        scopes: ["user:inference"],
      },
    }),
    { mode: 0o600 },
  );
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
  opts: {
    timeoutMs?: number;
    intervalMs?: number;
    label: string;
    failIf?: () => string | null;
  },
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const intervalMs = opts.intervalMs ?? 250;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    const fatal = opts.failIf?.();
    if (fatal) throw new Error(`Stopped waiting for ${opts.label}: ${fatal}`);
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

export interface ShutdownGuard {
  stop: () => Promise<void>;
  isCleanedUp: () => boolean;
}

export function createShutdownGuard(deps: {
  stopAsync: () => Promise<void>;
  cleanupSync: () => void;
  exit?: (code: number) => void;
}): ShutdownGuard {
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  let stopPromise: Promise<void> | null = null;
  let cleanedUp = false;

  const onExit = () => {
    if (!cleanedUp) {
      cleanedUp = true;
      deps.cleanupSync();
    }
  };

  const onSigInt = () => {
    void stop().finally(() => exit(130));
  };

  const onSigTerm = () => {
    void stop().finally(() => exit(143));
  };

  const unregisterHandlers = () => {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    process.off("exit", onExit);
  };

  const stop = (): Promise<void> => {
    if (!stopPromise) {
      stopPromise = (async () => {
        try {
          await deps.stopAsync();
        } finally {
          cleanedUp = true;
          unregisterHandlers();
        }
      })();
    }
    return stopPromise;
  };

  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);
  process.on("exit", onExit);

  return {
    stop,
    isCleanedUp: () => cleanedUp,
  };
}

export async function startLocalE2eStack(
  options: StartLocalE2eOptions = {},
): Promise<LocalE2eStack> {
  const callerEnv = options.callerEnv ?? process.env;
  const serverDir = options.serverDir ?? SERVER_DIR;
  assertSafeToStartLocalConvex(callerEnv, serverDir);

  let tempDir: string | null = null;
  let fakeClaudeDir: string | null = null;
  let convexChild: ChildProcess | null = null;
  let daemonChild: ChildProcess | null = null;
  const dotConvexDir = join(serverDir, ".convex");
  const hadDotConvexDir = existsSync(dotConvexDir);
  const localStateDir = join(dotConvexDir, "local");
  const serverEnvLocal = join(serverDir, ".env.local");
  const previousEnvLocal = existsSync(serverEnvLocal)
    ? readFileSync(serverEnvLocal, "utf8")
    : null;

  let localStateBackup: string | null = null;

  const restoreServerSteps = (): Array<() => void> => [
    () => rmSync(localStateDir, { recursive: true, force: true }),
    () => {
      if (localStateBackup && existsSync(localStateBackup))
        moveDir(localStateBackup, localStateDir);
    },
    () => {
      if (!hadDotConvexDir)
        rmSync(dotConvexDir, { recursive: true, force: true });
    },
    () => {
      if (previousEnvLocal !== null)
        writeFileSync(serverEnvLocal, previousEnvLocal, "utf8");
      else rmSync(serverEnvLocal, { force: true });
    },
  ];
  const removeTempDir = (): void => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  };
  const killFakeClaude = (signal: NodeJS.Signals) => (): void => {
    if (fakeClaudeDir) killPidFile(join(fakeClaudeDir, "pid"), signal);
  };

  const cleanupSync = (): void => {
    runCleanupSteps([
      killFakeClaude("SIGKILL"),
      () => killProcessGroup(daemonChild, "SIGKILL"),
      () => killProcessGroup(convexChild, "SIGKILL"),
      ...restoreServerSteps(),
      removeTempDir,
    ]);
  };

  const { stop } = createShutdownGuard({
    stopAsync: async () => {
      runCleanupSteps([killFakeClaude("SIGTERM")]);
      await stopChild(daemonChild).catch(() => {});
      await stopChild(convexChild).catch(() => {});
      runCleanupSteps([
        killFakeClaude("SIGKILL"),
        ...restoreServerSteps(),
        removeTempDir,
      ]);
    },
    cleanupSync,
  });

  try {
    tempDir = mkdtempSync(join(tmpdir(), "swarm-e2e-local-"));
    if (existsSync(localStateDir)) {
      localStateBackup = join(tempDir, "convex-local-backup");
      moveDir(localStateDir, localStateBackup);
    }
    const homeDir = join(tempDir, "home");
    const configDir = join(tempDir, "codecast");
    fakeClaudeDir = join(tempDir, "fake-claude");
    const fakeCodexDir = join(tempDir, "fake-codex");
    const tmuxTmpDir = join(tempDir, "tmux");
    const workspaceDir = join(tempDir, "workspace");
    const binDir = join(tempDir, "bin");
    const envFilePath = join(tempDir, "convex.env");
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

    const deploymentName = `anonymous:anonymous-e2e-${randomUUID().slice(0, 8)}`;
    writeFileSync(envFilePath, `CONVEX_DEPLOYMENT=${deploymentName}\n`);

    const convexEnv = cleanConvexEnv(callerEnv);
    const convexLog = createWriteStream(convexLogPath, { flags: "a" });
    convexChild = spawn(
      "bunx",
      [
        "convex",
        "dev",
        "--env-file",
        envFilePath,
        "--typecheck=disable",
        "--codegen=disable",
      ],
      {
        cwd: serverDir,
        env: convexEnv,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let convexReady = false;
    let convexExited: number | null = null;
    let convexTail = "";
    const onConvexChunk = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      convexLog.write(text);
      convexTail = (convexTail + text).slice(-2000);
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

    const deadline = Date.now() + 60_000;
    while (!convexReady) {
      if (convexExited !== null) {
        throw new Error(
          `Local Convex exited early (${convexExited}): ${convexTail.trim()}`,
        );
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for local Convex backend: ${convexTail.trim()}`,
        );
      }
      await Bun.sleep(250);
    }

    const localConfigPath = join(localStateDir, "default", "config.json");
    if (!existsSync(localConfigPath)) {
      throw new Error(`Expected local Convex config at ${localConfigPath}`);
    }
    const localConfig = JSON.parse(readFileSync(localConfigPath, "utf8")) as {
      ports?: { cloud?: number; site?: number };
      deploymentName?: string;
    };
    const actualDeployment = localConfig.deploymentName ?? "";
    const actualCloudPort = localConfig.ports?.cloud;
    const actualSitePort = localConfig.ports?.site;
    if (
      !actualDeployment.startsWith("anonymous-") ||
      !actualCloudPort ||
      !actualSitePort
    ) {
      throw new Error(
        `Unexpected local Convex config: ${JSON.stringify(localConfig)}`,
      );
    }
    const convexUrl = `http://127.0.0.1:${actualCloudPort}`;
    const siteUrl = `http://127.0.0.1:${actualSitePort}`;
    writeFileSync(
      envFilePath,
      [
        `CONVEX_DEPLOYMENT=anonymous:${actualDeployment}`,
        `CONVEX_URL=${convexUrl}`,
        `CONVEX_SITE_URL=${siteUrl}`,
        "",
      ].join("\n"),
    );
    assertLocalEnv(envFilePath);
    const { jwtPrivateKey, jwks } = generateAuthKeys();
    setLocalConvexEnvVar(
      "JWT_PRIVATE_KEY",
      jwtPrivateKey,
      envFilePath,
      convexEnv,
      serverDir,
    );
    setLocalConvexEnvVar("JWKS", jwks, envFilePath, convexEnv, serverDir);
    setLocalConvexEnvVar(
      "SITE_URL",
      "http://127.0.0.1:3200",
      envFilePath,
      convexEnv,
      serverDir,
    );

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
    writeFakeClaudeLogin(homeDir);
    const daemonEnv = buildIsolatedDaemonEnv(callerEnv, {
      homeDir,
      configDir,
      fakeClaudeDir,
      fakeCodexDir,
      tmuxTmpDir,
      binDir,
      convexUrl,
      siteUrl,
    });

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

    await waitUntil(
      () =>
        daemonOffersOwnedClaude(deviceId, envFilePath, convexEnv, serverDir),
      {
        timeoutMs: 45_000,
        intervalMs: 500,
        label: "isolated daemon to offer owned Claude sessions",
        failIf: () => {
          const daemonExit = daemonChild?.exitCode ?? null;
          const convexExit = convexChild?.exitCode ?? null;
          if (daemonExit === null && convexExit === null) return null;
          return [
            daemonExit !== null ? `daemon exited (${daemonExit})` : "",
            convexExit !== null ? `local Convex exited (${convexExit})` : "",
            `daemon log: ${logTail(daemonLogPath)}`,
            `daemon file log: ${logTail(join(configDir, "daemon.log"))}`,
            `Convex log: ${logTail(convexLogPath)}`,
          ]
            .filter(Boolean)
            .join("\n");
        },
      },
    );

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

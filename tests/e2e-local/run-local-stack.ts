import { startLocalE2eStack, type LocalE2eStack } from "./local-stack.ts";

let stack: LocalE2eStack | null = null;
let shuttingDown = false;

const shutdown = async (code: number) => {
  if (shuttingDown) return;
  shuttingDown = true;
  if (stack) {
    await stack.stop();
  }
  process.exit(code);
};

process.on("SIGINT", () => {
  void shutdown(130);
});
process.on("SIGTERM", () => {
  void shutdown(143);
});

stack = await startLocalE2eStack();

process.stdout.write(
  JSON.stringify(
    {
      convexUrl: stack.convexUrl,
      siteUrl: stack.siteUrl,
      userId: stack.userId,
      deviceId: stack.deviceId,
      email: stack.email,
      workspaceDir: stack.workspaceDir,
      configDir: stack.configDir,
      fakeClaudeDir: stack.fakeClaudeDir,
      fakeCodexDir: stack.fakeCodexDir,
      daemonLogPath: stack.daemonLogPath,
      convexLogPath: stack.convexLogPath,
    },
    null,
    2,
  ) + "\n",
);

await new Promise(() => {});

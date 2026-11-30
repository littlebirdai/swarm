import { startLocalE2eStack } from "./local-stack.ts";

const stack = await startLocalE2eStack();

const shutdown = async () => {
  await stack.stop();
  process.exit(0);
};

process.on("SIGINT", () => {
  void shutdown();
});
process.on("SIGTERM", () => {
  void shutdown();
});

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

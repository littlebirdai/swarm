export const DAEMON_GIT_CONFIG = ["-c", "core.hooksPath=/dev/null"] as const;

export function daemonGitArgs(args: readonly string[]): string[] {
  return [...DAEMON_GIT_CONFIG, ...args];
}

export function daemonWorktreeAddArgs(...args: string[]): string[] {
  return daemonGitArgs(["worktree", "add", ...args]);
}

export function daemonGitArgsAt(cwd: string, args: readonly string[]) {
  return daemonGitArgs(["-C", cwd, ...args]);
}

export const DAEMON_GIT_SHELL = `git ${DAEMON_GIT_CONFIG.join(" ")}`;

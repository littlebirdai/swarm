import { readFileSync } from "node:fs";

let boot: string | undefined;

export function osBootId(): string {
  if (boot) return boot;
  const value =
    process.platform === "linux"
      ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
      : /sec\s*=\s*(\d+)/u.exec(
          Bun.spawnSync(["/usr/sbin/sysctl", "-n", "kern.boottime"], {
            stderr: "ignore",
          }).stdout.toString("utf8"),
        )?.[1];
  if (!value) throw new Error("Cannot read the operating system boot identity");
  boot = value;
  return value;
}

export function processIdentity(
  pid: number,
): { start: string; state: string } | undefined {
  try {
    if (process.platform === "linux") {
      const line = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = line.slice(line.lastIndexOf(")") + 2).split(" ");
      return { start: fields[19]!, state: fields[0]! };
    }
    const result = Bun.spawnSync(
      ["/bin/ps", "-o", "stat=", "-o", "lstart=", "-p", String(pid)],
      {
        env: { LC_ALL: "C", TZ: "UTC" },
        stderr: "ignore",
      },
    );
    if (result.exitCode === 1) return;
    if (!result.success)
      throw new Error(`Cannot read the identity of process ${pid}`);
    const line = result.stdout.toString("utf8").trim();
    const match = /^(\S+)\s+(.+)$/u.exec(line);
    if (match) return { state: match[1]!, start: match[2]! };
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { status?: number };
    if (
      failure.code !== "ENOENT" &&
      failure.code !== "ESRCH" &&
      failure.status !== 1
    )
      throw error;
  }
}

export function groupAlive(pid: number, pidStart: string): boolean {
  try {
    process.kill(-pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
  }
  const leader = processIdentity(pid);
  return (
    !leader || (leader.start === pidStart && !leader.state.startsWith("Z"))
  );
}

export function killOwnedGroup(pid: number, pidStart: string): void {
  if (!groupAlive(pid, pidStart)) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

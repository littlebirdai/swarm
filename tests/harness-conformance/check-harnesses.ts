import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  conformanceAdapters,
  conformanceScenarios,
  runHarnessConformance,
  type ConformanceAdapter,
  type ConformanceScenario,
  type ConformanceTarget,
  type ScenarioResult,
} from "@codecast/provider-adapter/conformance";

const defaults: Record<
  ConformanceAdapter,
  { executable: string; model?: string }
> = {
  claude: { executable: "claude", model: "haiku" },
  codex: { executable: "codex" },
  acp: { executable: "grok" },
};

function flag(name: string) {
  const prefix = `--${name}=`;
  return process.argv
    .find((arg) => arg.startsWith(prefix))
    ?.slice(prefix.length);
}

function list<T extends string>(name: string, allowed: readonly T[]) {
  const value = flag(name);
  if (value === undefined) return [...allowed];
  const chosen = value.split(",").filter(Boolean);
  const unknown = chosen.filter((entry) => !allowed.includes(entry as T));
  if (unknown.length) {
    console.error(`Unknown ${name}: ${unknown.join(", ")}`);
    process.exit(2);
  }
  return chosen as T[];
}

const adapters = list("adapter", conformanceAdapters);
const scenarios = list("scenario", conformanceScenarios);
const targets: ConformanceTarget[] = adapters.map((adapter) => {
  const model = flag(`${adapter}-model`) ?? defaults[adapter].model;
  return {
    adapter,
    executable: [flag(`${adapter}-bin`) ?? defaults[adapter].executable],
    ...(model ? { model } : {}),
  };
});
const turnTimeout = flag("turn-timeout");
const workRoot = mkdtempSync(join(tmpdir(), "harness-conformance-"));
const label = { passed: "PASS", failed: "FAIL", uncheckable: "SKIP" } as const;

function line(result: ScenarioResult) {
  const seconds = (result.durationMs / 1000).toFixed(1);
  return `${label[result.verdict]} ${result.adapter} ${result.scenario} (${seconds}s) ${result.reason}: ${result.detail}`;
}

try {
  const report = await runHarnessConformance({
    targets,
    scenarios,
    env: process.env,
    workRoot,
    ...(turnTimeout ? { turnTimeoutMs: Number(turnTimeout) } : {}),
    onResult: (result) => console.log(line(result)),
  });
  for (const adapter of adapters)
    console.log(
      `${adapter}: ${report.checked[adapter] ?? 0}/${scenarios.length} scenarios checked against the real binary`,
    );
  console.log(
    `exit ${report.exitCode} after ${(report.durationMs / 1000).toFixed(1)}s`,
  );
  if (process.argv.includes("--json"))
    console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.exitCode;
} finally {
  if (!process.argv.includes("--keep"))
    rmSync(workRoot, { recursive: true, force: true });
}

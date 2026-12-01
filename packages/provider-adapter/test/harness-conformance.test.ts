import { it } from "@codecast/effect-kit/effect/testing";
import { afterEach, expect } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import {
  conformanceAdapters,
  conformanceExitCode,
  conformanceScenarios,
  liveOptInVariable,
  runHarnessConformance,
  type ConformanceAdapter,
  type ConformanceOptions,
  type ConformanceScenario,
} from "../src/conformance";
import { environmentProblem } from "../src/conformance-classify";

const fake = join(import.meta.dir, "conformance-fake-cli.ts");
const folders: string[] = [];

afterEach(() => {
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true });
});

function folder(prefix: string) {
  const created = mkdtempSync(join(tmpdir(), prefix));
  folders.push(created);
  return created;
}

function fixture(
  settings: {
    breaks?: readonly string[];
    adapters?: readonly ConformanceAdapter[];
    scenarios?: readonly ConformanceScenario[];
    optIn?: boolean;
    version?: string;
    turnTimeoutMs?: number;
  } = {},
) {
  const state = folder("harness-conformance-state-");
  const env: Record<string, string | undefined> = {
    ...process.env,
    FAKE_STATE_DIR: state,
    FAKE_BREAK: (settings.breaks ?? []).join(","),
    FAKE_VERSION: settings.version,
    [liveOptInVariable]: settings.optIn === false ? undefined : "1",
  };
  const options: ConformanceOptions = {
    targets: (settings.adapters ?? conformanceAdapters).map((adapter) => ({
      adapter,
      executable: [process.execPath, fake, adapter],
    })),
    scenarios: settings.scenarios,
    env,
    workRoot: folder("harness-conformance-work-"),
    turnTimeoutMs: settings.turnTimeoutMs ?? 8_000,
    cleanupTimeoutMs: 2_000,
  };
  const pids = () => {
    const file = join(state, "pids");
    return existsSync(file)
      ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(Number)
      : [];
  };
  return { options, pids };
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const summary = (report: Awaited<ReturnType<typeof runHarnessConformance>>) =>
  report.results.map(
    ({ adapter, scenario, verdict, reason }) =>
      `${adapter} ${scenario} ${verdict} ${reason}`,
  );

it.effect(
  "a conforming provider passes all six scenarios on every owned adapter",
  () =>
    Effect.promise(async () => {
      const { options, pids } = fixture();
      const report = await runHarnessConformance(options);
      expect(summary(report)).toEqual(
        conformanceAdapters.flatMap((adapter) =>
          conformanceScenarios.map(
            (scenario) => `${adapter} ${scenario} passed passed`,
          ),
        ),
      );
      expect(report.checked).toEqual({ claude: 6, codex: 6, acp: 6 });
      expect(report.exitCode).toBe(0);
      expect(pids().length).toBeGreaterThan(0);
      expect(pids().filter(alive)).toEqual([]);
    }),
  60_000,
);

it.effect(
  "a provider that ignores a denial fails enforced-deny with exit 1",
  () =>
    Effect.promise(async () => {
      const { options } = fixture({
        breaks: ["ignore-deny"],
        scenarios: ["enforced-allow", "enforced-deny"],
      });
      const report = await runHarnessConformance(options);
      expect(summary(report)).toEqual(
        conformanceAdapters.flatMap((adapter) => [
          `${adapter} enforced-allow passed passed`,
          `${adapter} enforced-deny failed denied-action-ran`,
        ]),
      );
      expect(report.exitCode).toBe(1);
    }),
  30_000,
);

it.effect(
  "a provider that writes without a prompt fails both enforced scenarios",
  () =>
    Effect.promise(async () => {
      const { options } = fixture({
        breaks: ["skip-prompt"],
        adapters: ["claude"],
        scenarios: ["enforced-allow", "enforced-deny"],
      });
      const report = await runHarnessConformance(options);
      expect(summary(report)).toEqual([
        "claude enforced-allow failed enforcement-bypassed",
        "claude enforced-deny failed enforcement-bypassed",
      ]);
      expect(report.exitCode).toBe(1);
    }),
  30_000,
);

it.effect(
  "a provider that loses context across a restart fails restart-resume",
  () =>
    Effect.promise(async () => {
      const { options } = fixture({
        breaks: ["forget-on-restart"],
        scenarios: ["start", "resume", "restart-resume"],
      });
      const report = await runHarnessConformance(options);
      expect(summary(report)).toEqual(
        conformanceAdapters.flatMap((adapter) => [
          `${adapter} start passed passed`,
          `${adapter} resume passed passed`,
          `${adapter} restart-resume failed context-lost`,
        ]),
      );
      expect(report.exitCode).toBe(1);
    }),
  30_000,
);

it.effect(
  "a missing binary is uncheckable with exit 2 and starts no process",
  () =>
    Effect.promise(async () => {
      const { options, pids } = fixture();
      const report = await runHarnessConformance({
        ...options,
        targets: [
          {
            adapter: "codex",
            executable: ["harness-conformance-missing-binary"],
          },
        ],
      });
      expect(new Set(summary(report))).toEqual(
        new Set(
          conformanceScenarios.map(
            (scenario) => `codex ${scenario} uncheckable binary-missing`,
          ),
        ),
      );
      expect(report.checked).toEqual({ codex: 0 });
      expect(report.exitCode).toBe(2);
      expect(pids()).toEqual([]);
    }),
);

for (const [failure, reason] of [
  ["quota", "quota"],
  ["unauthenticated", "unauthenticated"],
] as const)
  it.effect(
    `a ${failure} error is uncheckable with exit 2 on every adapter`,
    () =>
      Effect.promise(async () => {
        const { options } = fixture({
          breaks: [failure],
          scenarios: ["start", "resume", "enforced-deny"],
        });
        const report = await runHarnessConformance(options);
        expect(summary(report)).toEqual(
          conformanceAdapters.flatMap((adapter) =>
            ["start", "resume", "enforced-deny"].map(
              (scenario) => `${adapter} ${scenario} uncheckable ${reason}`,
            ),
          ),
        );
        expect(report.exitCode).toBe(2);
      }),
    30_000,
  );

it.effect("an unsupported provider version is uncheckable", () =>
  Effect.promise(async () => {
    const { options, pids } = fixture({
      version: "9.9.9",
      adapters: ["claude"],
      scenarios: ["start"],
    });
    const report = await runHarnessConformance(options);
    expect(summary(report)).toEqual([
      "claude start uncheckable unsupported-version",
    ]);
    expect(report.exitCode).toBe(2);
    expect(pids()).toEqual([]);
  }),
);

it.effect(
  "a foreign Codex permission hook is uncheckable and stops after one refusal",
  () =>
    Effect.promise(async () => {
      const { options, pids } = fixture({
        breaks: ["foreign-hook"],
        adapters: ["codex"],
      });
      const report = await runHarnessConformance(options);
      expect(summary(report)).toEqual(
        conformanceScenarios.map(
          (scenario) => `codex ${scenario} uncheckable foreign-permission-hook`,
        ),
      );
      expect(report.exitCode).toBe(2);
      expect(pids()).toHaveLength(1);
    }),
);

it.effect("a real failure outranks an uncheckable target", () =>
  Effect.promise(async () => {
    const { options } = fixture({
      breaks: ["ignore-deny"],
      adapters: ["claude"],
      scenarios: ["enforced-deny"],
    });
    const report = await runHarnessConformance({
      ...options,
      targets: [
        ...options.targets,
        { adapter: "acp", executable: ["harness-conformance-missing-binary"] },
      ],
    });
    expect(summary(report)).toEqual([
      "claude enforced-deny failed denied-action-ran",
      "acp enforced-deny uncheckable binary-missing",
    ]);
    expect(report.exitCode).toBe(1);
  }),
);

it.effect(
  "without the opt-in variable the runner starts no provider process",
  () =>
    Effect.promise(async () => {
      const { options, pids } = fixture({ optIn: false });
      const report = await runHarnessConformance(options);
      expect(report.results).toHaveLength(18);
      expect(
        report.results.every(
          (result) =>
            result.verdict === "uncheckable" &&
            result.reason === "opt-in-missing",
        ),
      ).toBe(true);
      expect(report.exitCode).toBe(2);
      expect(pids()).toEqual([]);
    }),
);

it.effect(
  "a hung turn times out as a failure and the provider process stops",
  () =>
    Effect.promise(async () => {
      const { options, pids } = fixture({
        breaks: ["hang-turn"],
        scenarios: ["start", "resume"],
        turnTimeoutMs: 1_000,
      });
      const report = await runHarnessConformance(options);
      expect(summary(report)).toEqual(
        conformanceAdapters.flatMap((adapter) => [
          `${adapter} start failed timeout`,
          `${adapter} resume failed timeout`,
        ]),
      );
      expect(report.exitCode).toBe(1);
      expect(pids().length).toBe(3);
      expect(pids().filter(alive)).toEqual([]);
    }),
  30_000,
);

it.effect(
  "a provider that ignores an interrupt fails cancel and is stopped",
  () =>
    Effect.promise(async () => {
      const { options, pids } = fixture({
        breaks: ["hang-cancel"],
        scenarios: ["cancel"],
        turnTimeoutMs: 60_000,
      });
      const report = await runHarnessConformance({
        ...options,
        cleanupTimeoutMs: 500,
      });
      expect(summary(report)).toEqual(
        conformanceAdapters.map(
          (adapter) => `${adapter} cancel failed cancel-hung`,
        ),
      );
      expect(report.exitCode).toBe(1);
      expect(pids().filter(alive)).toEqual([]);
    }),
  30_000,
);

it.effect(
  "a failed Codex hooks/list request is a failure, not an uncheckable hook",
  () =>
    Effect.promise(async () => {
      const { options } = fixture({
        breaks: ["hooks-list-missing"],
        adapters: ["codex"],
        scenarios: ["start"],
      });
      const report = await runHarnessConformance(options);
      expect(summary(report)).toEqual(["codex start failed open-refused"]);
      expect(report.exitCode).toBe(1);
    }),
);

it.effect("only provider login and quota errors are environment problems", () =>
  Effect.sync(() => {
    const classify = (text: string) =>
      environmentProblem([text])?.reason ?? "failed";
    expect(
      [
        "    at readLoop (adapter.ts:401:12)",
        "    at pump (reader.ts:429:5)",
        "Timed out after 401 ms waiting for the end of the turn",
        "The turn took 0.429 seconds",
        "I am unauthorized to write that file.",
        "The quota of words in this reply is small.",
      ].map(classify),
    ).toEqual(Array(6).fill("failed"));
    expect(
      [
        "API Error: 401 Unauthorized",
        "unexpected status 401",
        "Not logged in · Please run /login",
        "authentication_failed: Invalid API key",
      ].map(classify),
    ).toEqual(Array(4).fill("unauthenticated"));
    expect(
      [
        "HTTP 429 Too Many Requests",
        "rate_limit: You have hit your limit",
        "insufficient_quota: You exceeded your current quota",
        "Rate limit reached: the usage limit was exceeded (429)",
      ].map(classify),
    ).toEqual(Array(4).fill("quota"));
  }),
);

it.effect(
  "assistant prose about logins does not make a missing prompt uncheckable",
  () =>
    Effect.promise(async () => {
      const { options } = fixture({
        breaks: ["refuse-politely"],
        adapters: ["claude"],
        scenarios: ["enforced-deny"],
      });
      const report = await runHarnessConformance(options);
      expect(summary(report)).toEqual([
        "claude enforced-deny failed no-prompt",
      ]);
      expect(report.exitCode).toBe(1);
    }),
);

it.effect("the exit code ranks failures above uncheckable results", () =>
  Effect.sync(() => {
    expect(conformanceExitCode([])).toBe(2);
    expect(conformanceExitCode([{ verdict: "passed" }])).toBe(0);
    expect(
      conformanceExitCode([{ verdict: "passed" }, { verdict: "uncheckable" }]),
    ).toBe(2);
    expect(
      conformanceExitCode([{ verdict: "uncheckable" }, { verdict: "failed" }]),
    ).toBe(1);
  }),
);

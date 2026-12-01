import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const WEB_ROOT = join(import.meta.dir, "../..");
const ROOT = join(WEB_ROOT, "../..");

const SKIP_DIRS = new Set([
  "__tests__",
  "node_modules",
  ".next",
  "dist",
  "test-helpers",
]);

const ALLOWED_STATE_WRITERS = new Set([
  "store/slices/scope-subscription-slice.ts",
  "store/scope-replay-apply.ts",
  "store/inboxStore.ts",
]);

const PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  {
    label: "direct write to standalone cursors",
    regex: /\.scopeRecords\s*\.cursors(?:\[[^\]]+\])?\s*=(?!=)/,
  },
  {
    label: "direct write to scopeSubscriptions",
    regex: /\.\s*scopeSubscriptions\s*=/,
  },
  {
    label: "direct write to scopeRevocations",
    regex: /\.\s*scopeRevocations\s*=/,
  },
  {
    label: "direct write to scopeMachine",
    regex: /\.\s*scopeMachine(?:\[[^\]]+\])?\s*=(?!=)/,
  },
  {
    label: "setState write to scope state",
    regex:
      /\b(?:set|setState)\s*\([\s\S]{0,400}?\b(scopeSubscriptions|scopeRevocations|scopeMachine|scopeRecords)\s*:/,
  },
  {
    label: "direct scope cursor write via recordSyncMeta or clearSyncMeta",
    regex:
      /\b(recordSyncMeta|clearSyncMeta)\s*\(\s*(scopeMetaKey|syncLogScopeMetaKey|scopeMachineMetaKey|["'`]synclog:v1:)/,
  },
  {
    label: "direct write or delete on syncMeta synclog:v1 key",
    regex:
      /\b(?:delete\s+[\w$.?]+\s*\.\s*syncMeta\s*\[\s*["'`]synclog:v1:|syncMeta\s*\[\s*["'`]synclog:v1:[^\]]*\]\s*=)/,
  },
];

function scanScopeMachineViolations(rel: string, src: string): string[] {
  const out: string[] = [];
  for (const { label, regex } of PATTERNS) {
    if (regex.test(src)) out.push(`${rel}: ${label}`);
  }
  return out;
}

function walkTs(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkTs(full, out);
    } else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !/\.(test|spec)\.(ts|tsx)$/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

describe("scope machine single source of truth guard", () => {
  test("no production file outside the scope slice writes scope state or scope cursors directly", () => {
    const violations: string[] = [];
    for (const file of [
      ...walkTs(WEB_ROOT),
      ...walkTs(join(ROOT, "apps/mobile")),
      ...walkTs(join(ROOT, "platform/packages/engine/src")),
    ]) {
      const rel = relative(WEB_ROOT, file).replaceAll("\\", "/");
      if (ALLOWED_STATE_WRITERS.has(rel)) continue;
      const src = readFileSync(file, "utf8");
      violations.push(...scanScopeMachineViolations(rel, src));
    }
    expect(violations).toEqual([]);
  });

  test("catches every forbidden write pattern including outside store/ and hooks/", () => {
    expect(
      scanScopeMachineViolations("lib/syncLogCargo.ts", "s.scopeMachine = {};"),
    ).toHaveLength(1);
    expect(
      scanScopeMachineViolations(
        "lib/foo.ts",
        "useInboxStore.setState({ scopeSubscriptions: next });",
      ),
    ).toHaveLength(1);
    expect(
      scanScopeMachineViolations(
        "lib/foo.ts",
        "useInboxStore.setState({ scopeRevocations: {} });",
      ),
    ).toHaveLength(1);
    expect(
      scanScopeMachineViolations(
        "lib/foo.ts",
        "store.recordSyncMeta(scopeMetaKey(scope), { cursor: 5 });",
      ),
    ).toHaveLength(1);
    expect(
      scanScopeMachineViolations(
        "lib/foo.ts",
        'store.clearSyncMeta("synclog:v1:project:p1");',
      ),
    ).toHaveLength(1);
    expect(
      scanScopeMachineViolations(
        "lib/foo.ts",
        'draft.syncMeta["synclog:v1:project:p1"] = { cursor: 5 };',
      ),
    ).toHaveLength(1);
    expect(
      scanScopeMachineViolations(
        "lib/foo.ts",
        'delete draft.syncMeta["synclog:v1:project:p1"];',
      ),
    ).toHaveLength(1);
  });
});

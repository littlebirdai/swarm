import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import ts from "typescript";
import { availableParallelism } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

// Every Convex entry module must load on its own. The graph has cycles (a
// module that defines functions imports helpers that import it back), which
// ESM tolerates only while no module reads a binding during the partial load.
// A static import placed on the wrong edge throws "Cannot access 'mutation'
// before initialization" at load, and a dynamic import() instead is refused by
// the Convex runtime at call time.
//
// Whether a cycle throws depends on which module of it loads first, and
// Convex bundles each module as its own entry. So each entry loads in its own
// process: importing them all into one process lets an earlier entry warm the
// module cache, and a later entry that would throw on its own passes.
//
// The entries are every module Convex registers, subdirectories included
// (lib/, emails/, fileChanges/): the set _generated/api.d.ts lists.
const DIR = join(import.meta.dir);
const PKG = join(DIR, "..");
const entries = (readdirSync(DIR, { recursive: true }) as string[])
  .filter(
    (f) =>
      f.endsWith(".ts") &&
      !f.startsWith("_generated") &&
      !/\.(test|d)\.ts$/.test(f) &&
      f !== "schema.ts",
  )
  .sort();

type Load = { code: number | null; stderr: string };

async function loadAlone(file: string): Promise<Load> {
  const proc = Bun.spawn(
    [
      process.execPath,
      "-e",
      `await import(${JSON.stringify(join(DIR, file))})`,
    ],
    {
      cwd: PKG,
      stdout: "ignore",
      stderr: "pipe",
      timeout: 120_000,
    },
  );
  const [code, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stderr).text(),
  ]);
  return { code, stderr };
}

// One child per entry, at most `width` at a time, started in list order.
function limit(width: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async <T>(run: () => Promise<T>): Promise<T> => {
    if (active >= width) await new Promise<void>((go) => waiting.push(go));
    active++;
    try {
      return await run();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

// A child the spawn timeout killed (SIGTERM, 143) says nothing about its module: on a machine at load average in
// the hundreds a clean load can take minutes. It loads once more with nothing else in flight, and only that answer counts.
const KILLED = 143;
const alone = limit(1);
const settle = (f: string) =>
  loadAlone(f).catch((e) => ({ code: -1, stderr: String(e) }));

let loads: Map<string, Promise<Load>>;
beforeAll(() => {
  const slot = limit(Math.max(2, Math.min(8, availableParallelism())));
  loads = new Map(
    entries.map((f) => [
      f,
      slot(() => settle(f)).then((r) =>
        r.code === KILLED ? alone(() => settle(f)) : r,
      ),
    ]),
  );
});

describe("every entry module loads on its own", () => {
  for (const file of entries) {
    test(
      file,
      async () => {
        const { code, stderr } = await loads.get(file)!;
        expect({
          file,
          code,
          stderr:
            code === 0 ? "" : stderr.trim().split("\n").slice(-12).join("\n"),
        }).toEqual({
          file,
          code: 0,
          stderr: "",
        });
      },
      600_000,
    );
  }
});

test("nesting infrastructure never imports registered Convex functions", () => {
  const roots = [
    "lib/nesting-access-flush.state.ts",
    "lib/presence-access.state.ts",
    "lib/nesting-keys.state.ts",
    "lib/session-admission.state.ts",
  ];
  const builders = new Set([
    "mutation",
    "query",
    "internalMutation",
    "internalQuery",
    "action",
    "internalAction",
    "httpAction",
  ]);
  const visited = new Set<string>();
  const violations: string[] = [];
  function visit(file: string, via: string[]) {
    const name = relative(DIR, file);
    if (name.startsWith("_generated/") || visited.has(file)) return;
    visited.add(file);
    const chain = [...via, name];
    const source = ts.createSourceFile(
      name,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
    );
    const registered = source.statements.some(
      (stmt) =>
        ts.isVariableStatement(stmt) &&
        stmt.declarationList.declarations.some(
          ({ initializer }) =>
            initializer &&
            ts.isCallExpression(initializer) &&
            builders.has(initializer.expression.getText(source)),
        ),
    );
    if (name === "functions.ts" || registered) {
      violations.push(chain.join(" -> "));
      return;
    }
    for (const stmt of source.statements) {
      if (!ts.isImportDeclaration(stmt) && !ts.isExportDeclaration(stmt))
        continue;
      if (ts.isImportDeclaration(stmt)) {
        const clause = stmt.importClause;
        if (clause?.isTypeOnly) continue;
        if (
          !clause?.name &&
          clause?.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.every((item) => item.isTypeOnly)
        )
          continue;
      } else if (stmt.isTypeOnly) continue;
      const specifier = stmt.moduleSpecifier;
      if (
        !specifier ||
        !ts.isStringLiteral(specifier) ||
        !specifier.text.startsWith(".")
      )
        continue;
      const next = resolve(dirname(file), specifier.text);
      const path = [next + ".ts", join(next, "index.ts"), next].find(
        (p) => p.endsWith(".ts") && existsSync(p),
      );
      if (path) visit(path, chain);
    }
  }
  for (const root of roots) visit(join(DIR, root), []);
  expect(violations).toEqual([]);
});

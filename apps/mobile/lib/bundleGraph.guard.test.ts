import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  buildBootGraph,
  importChain,
  type GraphOptions,
} from "../../../apps/cli/src/bench/bootGraph";

// The native bundle's import graph, walked the way Metro walks it, in seconds
// and without Metro. It exists because a production OTA export failed after a
// 45 minute bundle (ct-50923): app/plan/[id].tsx imported the shared inbox
// store, the store imported the desktop stage, and the stage pulled in
// RoutePane, whose `@/app/tasks/page` import means "apps/web" to Next and
// "apps/mobile" to Metro. Metro applies the MOBILE tsconfig paths to every
// file it reads, so an `@/` import inside a shared web file either fails the
// build or silently binds to a mobile file of the same name.

const mobileRoot = path.resolve(import.meta.dir, "..");
const repoRoot = path.resolve(mobileRoot, "../..");

const ALIASES: [string, string][] = [
  ["@/", mobileRoot + "/"],
  ["@codecast/convex/", path.join(repoRoot, "apps/server") + "/"],
];

function metroOptions(platform: "ios" | "android"): GraphOptions {
  return {
    calls: true,
    platforms: [platform, "native"],
    alias: (spec) => {
      for (const [prefix, dir] of ALIASES)
        if (spec.startsWith(prefix)) return dir + spec.slice(prefix.length);
      return null;
    },
  };
}

// expo-router requires every file under app/, so each one is an entry.
function entries(): string[] {
  const out = [path.join(mobileRoot, "index.ts")];
  (function walk(dir: string) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\./.test(e.name))
        out.push(p);
    }
  })(path.join(mobileRoot, "app"));
  return out;
}

const rel = (f: string) => path.relative(repoRoot, f);

for (const platform of ["ios", "android"] as const) {
  describe(`${platform} bundle graph`, () => {
    const graph = buildBootGraph(entries(), repoRoot, metroOptions(platform));
    const chainTo = (file: string) =>
      (importChain(graph, file) ?? []).slice(1).map(rel).join(" -> ");

    test("every aliased import resolves to a file Metro can read", () => {
      // A specifier with only a .d.ts behind it is types; Babel erases the import.
      const typesOnly = (spec: string) =>
        fs.existsSync(
          metroOptions(platform).alias!(spec, "", repoRoot) + ".d.ts",
        );
      const broken = [...graph.externals].filter(
        (spec) =>
          ALIASES.some(([prefix]) => spec.startsWith(prefix)) &&
          !typesOnly(spec),
      );
      expect(broken).toEqual([]);
    });

    test("no file of the web app reaches the native bundle", () => {
      const webFiles = [...graph.nodes.keys()].filter((f) =>
        f.startsWith(path.join(repoRoot, "apps/web") + path.sep),
      );
      expect(webFiles.map(chainTo)).toEqual([]);
      const webSpecs = [...graph.externals].filter(
        (spec) => spec === "@codecast/web" || spec.startsWith("@codecast/web/"),
      );
      expect(webSpecs).toEqual([]);
    });

    test("no web route or desktop stage file reaches the native bundle", () => {
      const webOnly = [...graph.nodes.keys()].filter((f) =>
        /apps\/web\/(app\/|components\/RoutePane|components\/stage\/)/.test(f),
      );
      expect(webOnly.map(chainTo)).toEqual([]);
    });

    // One `import { captureException } from "@sentry/react"` in a shared hook
    // shipped ~300 files of a second Sentry version to the phone. Shared code
    // reports through ../lib/analytics, which has a native twin. The web's
    // router is web only too: its build reads `import.meta`, which Hermes
    // refuses, so one router hook in a shared lane module fails the bundle.
    test("no web only SDK reaches the native bundle", () => {
      const WEB_ONLY = [
        "@sentry/react",
        "@sentry/browser",
        "posthog-js",
        "dexie",
        "next",
        "react-router",
        "react-router-dom",
      ];
      const hit = [...graph.externals].filter((spec) =>
        WEB_ONLY.some((pkg) => spec === pkg || spec.startsWith(pkg + "/")),
      );
      expect(hit).toEqual([]);
    });

    // Hermes cannot parse `import.meta` at all (not even under a typeof
    // check): one reachable file fails the whole bundle with a SyntaxError,
    // as web/lib/convexUrl.ts did through the commit screen's repo hook.
    test("no file in the native bundle reads import.meta", () => {
      const offenders = [...graph.nodes.keys()].filter((file) => {
        if (file.includes("/node_modules/") || !fs.existsSync(file))
          return false;
        // Comments and string contents are text, not code (a template of example code may name it).
        const code = fs
          .readFileSync(file, "utf8")
          .replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "")
          .replace(
            /`(?:\\[\s\S]|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g,
            '""',
          );
        return /\bimport\.meta\b/.test(code);
      });
      expect(offenders.map(chainTo)).toEqual([]);
    });

    test("a shared web file never uses the @/ alias, which Metro points at mobile", () => {
      const offenders: string[] = [];
      for (const file of graph.nodes.keys()) {
        if (!file.includes("/apps/web/")) continue;
        if (
          /from\s*["']@\/|(?:import|require)\(\s*["']@\//.test(
            fs.readFileSync(file, "utf8"),
          )
        )
          offenders.push(rel(file));
      }
      expect(offenders).toEqual([]);
    });
  });
}

describe("mobile source", () => {
  test("no mobile file imports the web app", () => {
    const offenders: string[] = [];
    (function walk(dir: string) {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === "node_modules" || e.name.startsWith(".")) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (
          /\.(ts|tsx|js|cjs|mjs)$/.test(e.name) &&
          p !== path.join(mobileRoot, "lib/bundleGraph.guard.test.ts") &&
          /(?:from\s*|import\s*\(\s*|import\s+|require\(\s*|mock\.module\(\s*)["']@codecast\/web(?:\/|["'])/.test(
            fs.readFileSync(p, "utf8"),
          )
        )
          offenders.push(rel(p));
      }
    })(mobileRoot);
    expect(offenders).toEqual([]);
  });

  test("the app does not depend on the web package", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(mobileRoot, "package.json"), "utf8"),
    );
    const deps = {
      ...pkg.dependencies,
      ...pkg.devDependencies,
      ...pkg.peerDependencies,
    };
    expect(Object.keys(deps)).not.toContain("@codecast/web");
  });
});

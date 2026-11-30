import { mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { checkTraces } from "./check-traces";
import { parseRuleSections } from "./config-rules";
import expectations from "./expectations.json";
import { assignModelShards, TRACE_CHECK_COST } from "./model-shards";
import { parseTlcResult } from "./tlc-result";

const version = "1.7.4";
const sha256 =
  "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";
const modelDir = import.meta.dir;

type Expected = {
  invariants: string[];
  properties: string[];
  violations: string[];
  distinctStates?: number;
  stopAfterCounterexamples?: boolean;
};

async function tlcJar() {
  const cache = join(
    process.env.XDG_CACHE_HOME || join(homedir(), ".cache"),
    "swarm",
    "tlc",
  );
  const path = join(cache, `tla2tools-${version}.jar`);
  const file = Bun.file(path);

  try {
    if (await file.exists()) {
      const digest = Bun.CryptoHasher.hash("sha256", await file.bytes(), "hex");
      if (digest !== sha256) {
        throw new Error(`SHA-256 mismatch. Remove ${path} and retry.`);
      }
      return path;
    }

    const response = await fetch(
      `https://github.com/tlaplus/tlaplus/releases/download/v${version}/tla2tools.jar`,
      { signal: AbortSignal.timeout(30_000) },
    );
    if (!response.ok)
      throw new Error(`Download returned HTTP ${response.status}.`);
    const bytes = await response.bytes();
    if (Bun.CryptoHasher.hash("sha256", bytes, "hex") !== sha256) {
      throw new Error("SHA-256 mismatch for the download.");
    }
    await mkdir(cache, { recursive: true });
    const download = await mkdtemp(join(cache, "download-"));
    try {
      const temporary = join(download, "tla2tools.jar");
      await Bun.write(temporary, bytes);
      await rename(temporary, path);
    } finally {
      await rm(download, { recursive: true, force: true });
    }
    return path;
  } catch (error) {
    throw new Error(`Cannot use TLC ${version}: ${error}`);
  }
}

async function check(
  java: string,
  jar: string,
  model: string,
  configName: string,
  expected: Expected,
) {
  const dir = await mkdtemp(join(tmpdir(), "swarm-tlc-"));
  const configPath = join(dir, configName);
  try {
    let config = await Bun.file(join(modelDir, configName)).text();
    let sections = parseRuleSections(config);
    const invariants = sections.flatMap((section) =>
      section.kind === "invariants" ? section.names : [],
    );
    const properties = sections.flatMap((section) =>
      section.kind === "properties" ? section.names : [],
    );
    if (
      invariants.length + properties.length === 0 ||
      JSON.stringify(invariants.toSorted()) !==
        JSON.stringify(expected.invariants.toSorted()) ||
      JSON.stringify(properties.toSorted()) !==
        JSON.stringify(expected.properties.toSorted())
    ) {
      throw new Error(
        `Rules differ from expectations. Found invariants [${invariants.join(", ")}] and properties [${properties.join(", ")}].`,
      );
    }
    let seen = 0;
    while (true) {
      await Bun.write(configPath, config);
      const tlc = Bun.spawn(
        [
          java,
          "-Xmx512m",
          `-Djava.io.tmpdir=${dir}`,
          "-XX:+UseParallelGC",
          "-cp",
          jar,
          "tlc2.TLC",
          "-workers",
          "1",
          "-seed",
          "1",
          "-fp",
          "0",
          "-lncheck",
          "final",
          "-metadir",
          dir,
          "-config",
          configPath,
          model,
        ],
        { cwd: modelDir, stdout: "pipe", stderr: "pipe", timeout: 120_000 },
      );
      const [exitCode, stdout, stderr] = await Promise.all([
        tlc.exited,
        new Response(tlc.stdout).text(),
        new Response(tlc.stderr).text(),
      ]);
      const result = parseTlcResult(exitCode, stdout + stderr, properties);
      const nextRule = expected.violations[seen];
      const actualRule =
        result.outcome === "violated" ? result.rule : undefined;
      if (actualRule !== nextRule) {
        throw new Error(
          `Expected ${nextRule ?? "holds"}, got ${actualRule ?? "holds"}.\n${stdout}`,
        );
      }
      if (result.outcome === "violated") seen++;
      if (
        result.outcome === "holds" ||
        (seen === expected.violations.length &&
          (expected.stopAfterCounterexamples || result.kind === "property"))
      ) {
        if (
          expected.distinctStates !== undefined &&
          expected.distinctStates !== result.distinctStates
        ) {
          throw new Error(
            `Expected ${expected.distinctStates} distinct states, got ${result.distinctStates}.`,
          );
        }
        const rules = expected.violations.join(", ") || "holds";
        console.log(
          `${configName}: ${rules} (${result.distinctStates === undefined ? "initial state" : `${result.distinctStates} distinct states`})`,
        );
        return;
      }

      const section = sections.find(
        ({ kind, names }) =>
          kind === "invariants" &&
          actualRule !== undefined &&
          names.includes(actualRule),
      );
      if (!section) {
        throw new Error(
          `Cannot remove checked invariant ${actualRule} from ${configName}.`,
        );
      }
      const remaining = section.names.filter((name) => name !== actualRule);
      const replacement = remaining.length
        ? `INVARIANTS ${remaining.join(" ")}`
        : "";
      config =
        config.slice(0, section.start) +
        replacement +
        config.slice(section.end);
      sections = parseRuleSections(config);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const entries: Record<string, Record<string, Expected>> = expectations;
const configs = Object.entries(entries).flatMap(([model, registered]) =>
  Object.entries(registered).map(([name, expected]) => ({
    model,
    name,
    expected,
  })),
);
const files = await readdir(modelDir);
const registered = [
  ...Object.keys(entries).map((model) => `${model}.tla`),
  ...configs.map(({ name }) => `${name}.cfg`),
];
const checkedFiles = files.filter((name) => /\.(cfg|tla)$/.test(name)).sort();
if (JSON.stringify(registered.sort()) !== JSON.stringify(checkedFiles)) {
  throw new Error(
    "Each TLA+ module and config must appear once in expectations.json.",
  );
}

const { values } = parseArgs({
  options: {
    shard: { type: "string" },
    traces: { type: "boolean" },
    update: { type: "boolean" },
  },
});
if (
  (values.traces && values.shard !== undefined) ||
  (values.update && !values.traces)
) {
  throw new Error("Use --shard i/n or --traces [--update].");
}
const shard = /^([1-9]\d*)\/([1-9]\d*)$/.exec(values.shard ?? "1/1");
const index = Number(shard?.[1]);
const count = Number(shard?.[2]);
if (
  !Number.isSafeInteger(index) ||
  !Number.isSafeInteger(count) ||
  index > count
) {
  throw new Error("Use --shard i/n with 1 <= i <= n.");
}
if (count > configs.length) {
  throw new Error(
    `Use at most ${configs.length} shards: each shard must check at least one configuration.`,
  );
}

const java = Bun.which(
  process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", "java") : "java",
);
if (
  !java ||
  (await Bun.spawn([java, "-version"], { stderr: "ignore" }).exited) !== 0
) {
  throw new Error(
    "Java is required for TLC. Set JAVA_HOME or put java on PATH.",
  );
}
const jar = await tlcJar();
if (index === 1) {
  await checkTraces(java, jar, values.update ?? false);
}
if (values.traces) process.exit(0);

const selected =
  values.shard === undefined
    ? configs
    : assignModelShards(configs, count, [TRACE_CHECK_COST])[index - 1];
if (selected === undefined || selected.length === 0) {
  throw new Error(`Shard ${index}/${count} has no configurations.`);
}
let failed = false;
for (const { model, name, expected } of selected) {
  try {
    await check(java, jar, model, `${name}.cfg`, expected);
  } catch (error) {
    console.error(`${name}.cfg: ${error}`);
    failed = true;
  }
}
if (failed) process.exitCode = 1;

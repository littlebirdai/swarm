import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import {
  buildBootGraph,
  callImportSpecifiers,
  staticImportSpecifiers,
} from "../bench/bootGraph.js";
import type { PoolOperation } from "./pool-wire.js";

test("only snapshot-gated worker operations can reach the redactor", async () => {
  const worker = new URL("../daemon-pool.worker.ts", import.meta.url);
  const redactor = fileURLToPath(new URL("../redact.ts", import.meta.url));
  const source = await Bun.file(worker).text();
  const host = await Bun.file(
    new URL("../daemon-pool-worker-host.ts", import.meta.url),
  ).text();
  const gate = host.split("requiresRedaction:")[1]?.split(",")[0] ?? "";
  const gated = new Set(
    [...gate.matchAll(/operation === "([^"]+)"/g)].map((match) => match[1]),
  );
  expect([...gated]).toEqual(["ingestDirect", "prepareBatch"]);

  const handlers = source.slice(
    source.indexOf("async function scan("),
    source.indexOf("const workerCodes"),
  );
  const [scan, dispatch] = handlers.split("async function run(");
  const operations = [
    ...dispatch.matchAll(/case "([^"]+)":([\s\S]*?)(?=case "|$)/g),
  ];
  expect(operations.map((match) => match[1])).toEqual([
    "ping",
    "scan",
    "ingestDirect",
    "prepareBatch",
  ] satisfies PoolOperation[]);
  for (const [, operation, handler] of operations) {
    const imports = [
      ...staticImportSpecifiers(source),
      ...callImportSpecifiers(operation === "scan" ? scan + handler : handler),
    ];
    const reachesRedactor = imports
      .filter((specifier) => specifier.startsWith("."))
      .some((specifier) => {
        const file = fileURLToPath(
          new URL(specifier.replace(/\.js$/, ".ts"), worker),
        );
        return buildBootGraph(file, undefined, { calls: true }).nodes.has(
          redactor,
        );
      });
    if (operation === "prepareBatch") expect(reachesRedactor).toBe(true);
    if (reachesRedactor) expect(gated.has(operation), operation).toBe(true);
  }
}, 30_000);

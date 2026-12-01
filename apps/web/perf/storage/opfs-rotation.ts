import {
  epochId,
  type CacheEpoch,
} from "../../store/persistence/sqlite/protocol";
import { check } from "./fixture";
import { startWorker } from "./worker-client";

async function copyAfterTermination(accountEpoch: number, hot: boolean) {
  const source: CacheEpoch = {
    schemaVersion: 116,
    accountEpoch,
    generation: 1,
    copyLineage: 1,
    principal: "browser-fixture",
    updatedAt: 1,
  };
  const target = { ...source, generation: 2, updatedAt: 2 };
  const writer = startWorker();
  try {
    await writer.call("seedRotation", source, hot);
  } finally {
    writer.terminate();
  }
  const reader = startWorker();
  try {
    return {
      target,
      result: await reader.call("inspectRotation", source, target),
    };
  } finally {
    reader.terminate();
  }
}

export async function checkOpfsRotation(
  report: (name: string) => Promise<unknown>,
) {
  const errors: string[] = [];
  const run = async (name: string, body: () => Promise<void>) => {
    try {
      await body();
      await report(`PASS ${name}`);
    } catch (error) {
      errors.push(`${name}: ${String(error)}`);
      await report(`FAIL ${errors.at(-1)}`);
    }
  };
  await run("OPFS copy after worker termination", async () => {
    const { result } = await copyAfterTermination(1, false);
    check(
      result.committed === '"original"',
      "Copied file lost a committed row",
    );
  });
  await run("Copy recovers the hot rollback journal", async () => {
    const { result } = await copyAfterTermination(2, true);
    check(
      result.committed === '"original"',
      "Recovery changed a committed row",
    );
    check(
      result.uncommitted === undefined,
      "Recovery retained an uncommitted row",
    );
    check(
      result.largeValue === "x",
      "Recovery retained spilled uncommitted pages",
    );
  });
  await run("Rewritten scope cursors pass quick_check", async () => {
    const { target, result } = await copyAfterTermination(3, false);
    check(result.integrity === "ok", "Copied file failed SQLite quick_check");
    const cursor = JSON.parse(result.cursor ?? "null");
    check(
      cursor?.generationId === epochId(target),
      "Cursor did not bind to the target epoch",
    );
    check(cursor?.cursor === 42, "Cursor value changed during copy");
    check(
      result.staleCursor === undefined,
      "Copy retained a stale scope cursor",
    );
  });
  if (errors.length) throw new Error(errors.join("\n"));
}

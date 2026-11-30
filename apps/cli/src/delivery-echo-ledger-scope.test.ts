import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeliveryEchoLedger, echoSignature } from "./deliveryEchoLedger.js";

const dirs: string[] = [];
function ledger(): DeliveryEchoLedger {
  const dir = mkdtempSync(join(tmpdir(), "echo-ledger-"));
  dirs.push(dir);
  return new DeliveryEchoLedger(join(dir, "ledger.sqlite"));
}
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const at = Date.now() - 60_000;
const user = (content: string, uuid: string, timestamp = at + 1000) => ({
  messageUuid: uuid,
  role: "human",
  content,
  timestamp,
});
const ids = (rows: ReadonlyArray<object>) =>
  rows.map((r) => (r as { deliveryIds?: string[] }).deliveryIds ?? null);

describe("a delivery id belongs to one conversation", () => {
  test("two conversations that hand over the same delivery id each pair their own echo", () => {
    const l = ledger();
    for (const conversationId of ["c", "d"])
      l.expect({
        messageId: "client-1",
        conversationId,
        payload: `run the ${conversationId} checks`,
        submittedAt: at,
      });
    expect(ids(l.stamp("d", [user("run the d checks", "ud")]))).toEqual([
      ["client-1"],
    ]);
    expect(l.echoed("c", "client-1")).toBe(false);
    l.forget("d", "client-1");
    expect(ids(l.stamp("c", [user("run the c checks", "uc")]))).toEqual([
      ["client-1"],
    ]);
    expect([l.echoed("c", "client-1"), l.echoed("d", "client-1")]).toEqual([
      true,
      true,
    ]);
  });

  test("a ledger written before the conversation scope keeps its open deliveries", () => {
    const dir = mkdtempSync(join(tmpdir(), "echo-ledger-"));
    dirs.push(dir);
    const file = join(dir, "ledger.sqlite");
    const old = new Database(file, { create: true, strict: true });
    old.exec(`CREATE TABLE deliveries (
        messageId TEXT PRIMARY KEY, conversationId TEXT NOT NULL,
        submittedAt INTEGER NOT NULL, signature TEXT NOT NULL,
        exactUuid TEXT, echoKey TEXT, echoedAt INTEGER
      );`);
    old
      .query(
        "INSERT INTO deliveries (messageId, conversationId, submittedAt, signature) VALUES (?, ?, ?, ?)",
      )
      .run("pm1", "c", at, echoSignature("continue with the tests"));
    old.close();
    const l = new DeliveryEchoLedger(file);
    try {
      expect(
        ids(l.stamp("c", [user("continue with the tests", "u1")])),
      ).toEqual([["pm1"]]);
      l.expect({
        messageId: "pm1",
        conversationId: "d",
        payload: "another conversation",
        submittedAt: at,
      });
      expect(l.echoed("d", "pm1")).toBe(false);
    } finally {
      l.close();
    }
  });
});

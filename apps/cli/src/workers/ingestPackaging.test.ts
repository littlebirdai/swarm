import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { SharedWorkerThreadPool } from "../daemon-pool-worker-host.js";
import { ingestIdentity } from "./ingest-jobs.js";
import { type IngestJob, type IngestResult } from "./ingestTypes.js";
test("the real worker ingests transcripts and SQLite databases", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "f3-package-"));
  const config = path.join(home, "config");
  fs.mkdirSync(config);
  const pool = await SharedWorkerThreadPool.start();
  const host = pool.createKindHost("ingest");
  const read = async (
    client: IngestJob["client"],
    file: string,
    sessionId = "full-fixture-id",
  ) => {
    const generation = "fixture-generation",
      job = {
        client,
        file,
        sessionId,
        generation,
        identity: ingestIdentity(fs.statSync(file)),
        offset: 0,
      };
    return (await host.request("ingestDirect", job, {
      timeoutMs: 10_000,
    })) as IngestResult;
  };
  try {
    const file = path.join(home, "input.jsonl"),
      text = "fixture 🫠 " + "a".repeat(300_000);
    fs.writeFileSync(
      file,
      JSON.stringify({
        type: "user",
        uuid: "package-id",
        timestamp: "2026-09-05T12:00:00Z",
        message: { role: "user", content: text },
      }) + "\n",
    );
    const parsed = await read("claude", file);
    expect(parsed.messages[0].content).toBe(text);
    expect(parsed.bytesConsumed).toBe(fs.statSync(file).size);
    expect(parsed.signatures).toHaveLength(1);
    expect(parsed.messageTitles).toEqual([text.slice(0, 50) + "..."]);
    expect(parsed.handoffParents).toEqual([null]);
    expect(parsed.metadata.permissionPrompt).toBeNull();
    expect(host.state.pid).toBeGreaterThan(1);
    const dbFile = path.join(home, "cursor.db"),
      db = new Database(dbFile);
    db.run("CREATE TABLE ItemTable(key TEXT,value TEXT)");
    db.run("INSERT INTO ItemTable VALUES(?,?)", [
      "workbench.panel.aichat.view.aichat.chatdata",
      JSON.stringify({
        tabs: [
          {
            bubbles: [
              {
                type: "user",
                id: "sqlite-id",
                initText: "SQLite package",
                contextCacheTimestamp: 1000,
              },
            ],
          },
        ],
      }),
    ]);
    db.close();
    expect((await read("cursorDb", dbFile)).messages[0].content).toBe(
      "SQLite package",
    );
    const opFile = path.join(home, "opencode.db"),
      op = new Database(opFile);
    op.run(
      "CREATE TABLE session(id TEXT,directory TEXT,title TEXT,version TEXT,project_id TEXT,slug TEXT,time_created INTEGER,time_updated INTEGER)",
    );
    op.run(
      "CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,data TEXT)",
    );
    op.run(
      "CREATE TABLE part(id TEXT,message_id TEXT,session_id TEXT,data TEXT)",
    );
    op.run(
      "INSERT INTO session VALUES('ses_fixture','/tmp','title','1','p','s',1,2)",
    );
    op.run("INSERT INTO message VALUES(?,?,?,?)", [
      "m",
      "ses_fixture",
      1,
      JSON.stringify({ role: "user", time: { created: 1 } }),
    ]);
    op.run("INSERT INTO part VALUES(?,?,?,?)", [
      "p",
      "m",
      "ses_fixture",
      JSON.stringify({ type: "text", text: "Opencode package" }),
    ]);
    op.close();
    expect(
      (await read("opencode", opFile, "ses_fixture")).messages[0].content,
    ).toBe("Opencode package");
    expect(fs.readdirSync(config)).toEqual([]);
    expect(fs.existsSync(path.join(home, ".codecast"))).toBe(false);
  } finally {
    await pool.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 30_000);

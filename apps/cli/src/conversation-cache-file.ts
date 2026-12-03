import * as fs from "fs";
import { createCoalescedFileWriter } from "./coalesced-file-writer.js";
import type { ConversationCache } from "./daemon-commands/dependencies.js";

export type ConversationCacheFile = {
  read(): ConversationCache;
  save(cache: ConversationCache): void;
  idle(): Promise<void>;
  flushSync(): void;
};

export function createConversationCacheFile(
  file: string,
  log: (line: string) => void,
): ConversationCacheFile {
  let memo: { data: ConversationCache; mtimeMs: number; size: number } | null =
    null;
  let unsaved: ConversationCache | null = null;
  let saves = 0;
  let writing: { data: ConversationCache; save: number } | null = null;
  const writer = createCoalescedFileWriter(file, {
    mode: 0o600,
    onCommitted: async () => {
      const written = writing;
      writing = null;
      if (!written) return;
      try {
        const stat = await fs.promises.stat(file);
        memo = { data: written.data, mtimeMs: stat.mtimeMs, size: stat.size };
      } catch {
        memo = null;
      }
      if (written.save === saves) unsaved = null;
    },
    onError: (err) => {
      writing = null;
      log(
        `Failed to write conversation cache: ${err instanceof Error ? err.message : String(err)}`,
      );
    },
  });

  function readConversationCache(): ConversationCache {
    if (unsaved) return unsaved;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      return {};
    }
    if (memo && memo.mtimeMs === stat.mtimeMs && memo.size === stat.size)
      return memo.data;
    try {
      const data = JSON.parse(
        fs.readFileSync(file, "utf-8"),
      ) as ConversationCache;
      memo = { data, mtimeMs: stat.mtimeMs, size: stat.size };
      return data;
    } catch {
      return {};
    }
  }

  function saveConversationCache(cache: ConversationCache): void {
    unsaved = cache;
    const save = ++saves;
    void writer.write(() => {
      writing = { data: cache, save };
      return JSON.stringify(cache);
    });
  }

  function flushConversationCacheSync(): void {
    if (!unsaved || !writer.dirty()) return;
    try {
      writer.writeSync(JSON.stringify(unsaved));
      unsaved = null;
    } catch (err) {
      log(
        `Failed to write conversation cache: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return {
    read: readConversationCache,
    save: saveConversationCache,
    idle: () => writer.idle(),
    flushSync: flushConversationCacheSync,
  };
}

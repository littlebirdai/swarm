import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import {
  cleanupStaleEpochDirectories,
  isOpfsContentionOrQuotaError,
  isQuotaError,
  openOpfsSahPoolDatabase,
} from "./driver";
import {
  copyPool,
  prepareCopiedDatabase,
  SAH_CONTENTION_RETRY_MS,
  type PoolDirectory,
} from "./opfs-copy";
import {
  epochDirectory,
  epochId,
  parseCacheEpoch,
  type SqliteOwnerCommand,
} from "./protocol";
import { browserChannels } from "./broadcast-transport";
import { createSqliteWorkerHost, type SqliteWorkerHost } from "./worker-host";

const workerId = crypto.randomUUID();
let host: SqliteWorkerHost | null = null;
let queue = Promise.resolve();

async function handleMessage(message: SqliteOwnerCommand) {
  if (message.type === "close") {
    await host?.close();
    return;
  }
  if (message.type !== "init") {
    await host?.handleOwnerMessage(message);
    return;
  }
  if (host) return;
  const epoch = parseCacheEpoch(JSON.stringify(message.epoch));
  const source =
    message.copyFrom && parseCacheEpoch(JSON.stringify(message.copyFrom));
  if (
    !epoch?.principal ||
    (message.copyFrom &&
      (!source ||
        !message.unpublished ||
        source.schemaVersion !== epoch.schemaVersion ||
        source.principal !== epoch.principal ||
        epochId(source) === epochId(epoch)))
  )
    return;

  const published = message.publishedEpoch ?? source ?? epoch;
  const cleanup = (serving = false) =>
    cleanupStaleEpochDirectories(serving ? epoch : published, { keep: epoch });
  host = createSqliteWorkerHost({
    workerId,
    epoch,
    unpublished: message.unpublished,
    publishedEpochId: epochId(published),
    channelTransport: browserChannels(),
    cleanupQuota: cleanup,
    async openDatabase(target, onWriteError) {
      const sqlite = await sqlite3InitModule();
      if (source) {
        const root = await navigator.storage.getDirectory();
        const targetName = epochDirectory(target).slice(1);
        let retry = 0;
        let quotaRetried = false;
        for (;;) {
          try {
            await copyPool(root as unknown as PoolDirectory, source, target);
            const opened = await openOpfsSahPoolDatabase(
              sqlite,
              target,
              onWriteError,
            );
            try {
              prepareCopiedDatabase(
                opened.driver,
                source,
                target,
                message.reset,
              );
              return opened;
            } catch (error) {
              await opened.close();
              throw error;
            }
          } catch (error) {
            const quota = isQuotaError(error);
            const delay =
              SAH_CONTENTION_RETRY_MS[
                Math.min(retry, SAH_CONTENTION_RETRY_MS.length - 1)
              ];
            if (
              quota
                ? quotaRetried
                : delay === undefined || !isOpfsContentionOrQuotaError(error)
            )
              throw error;
            await root
              .removeEntry(targetName, { recursive: true })
              .catch((failure: unknown) => {
                if (
                  !(failure instanceof DOMException) ||
                  failure.name !== "NotFoundError"
                )
                  throw failure;
              });
            if (quota) {
              quotaRetried = true;
              await cleanup();
            } else {
              retry++;
              await new Promise((resolve) => setTimeout(resolve, delay));
            }
          }
        }
      }
      return openOpfsSahPoolDatabase(sqlite, target, onWriteError).catch(
        async (error: unknown) => {
          if (!isQuotaError(error)) throw error;
          await cleanup();
          return openOpfsSahPoolDatabase(sqlite, target, onWriteError);
        },
      );
    },
    postToOwner: (reply) => self.postMessage(reply),
  });
  await host.start();
}

self.onmessage = (event: MessageEvent<SqliteOwnerCommand>) => {
  if (!event.data || typeof event.data.type !== "string") return;
  queue = queue
    .then(() => handleMessage(event.data))
    .catch((error: unknown) => {
      queueMicrotask(() => {
        throw error;
      });
    });
};

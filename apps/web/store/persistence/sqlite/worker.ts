import { retryPoolCopy } from "./pool-copy-retry";
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import {
  cleanupStaleEpochDirectories,
  isQuotaError,
  openOpfsSahPoolDatabase,
} from "./driver";
import {
  copyPool,
  prepareCopiedDatabase,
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
        return retryPoolCopy(
          async () => {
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
          },
          async () => {
            try {
              await root.removeEntry(targetName, { recursive: true });
            } catch (error) {
              if (
                !(error instanceof DOMException) ||
                error.name !== "NotFoundError"
              )
                throw error;
            }
          },
          cleanup,
        );
      }
      const open = async () => {
        const opened = await openOpfsSahPoolDatabase(
          sqlite,
          target,
          onWriteError,
        );
        if (!message.reset) return opened;
        try {
          prepareCopiedDatabase(
            opened.driver,
            undefined,
            target,
            message.reset,
          );
          return opened;
        } catch (error) {
          await opened.close();
          throw error;
        }
      };
      return open().catch(async (error: unknown) => {
        if (!isQuotaError(error)) throw error;
        await cleanup();
        return open();
      });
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

import { expect, test } from "bun:test";
import { executeRetryOperation } from "./transcript-pass-support.js";
import { finishPreparationMessage } from "./messagePreparation.js";
import type {
  RetryOperation,
  RetryQueue,
} from "@codecast/transcript-ingest/retry-queue";
import type { SyncService } from "./syncService.js";
import { strictStub } from "./test-helpers/strictStub.js";

for (const uploaded of [true, false]) {
  test(`retry drain ${uploaded ? "persists successful image offloads before sending" : "keeps an unchanged batch without persisting"}`, async () => {
    const message = finishPreparationMessage({
      role: "human",
      content: "image fixture",
      timestamp: 1,
      images: [{ mediaType: "image/png", data: "Zml4dHVyZQ==" }],
    });
    const params = { conversationId: "conversation", messages: [message] };
    const operation: RetryOperation = {
      type: "addPreparedMessages",
      params,
      id: "op",
      attempts: 1,
      nextRetryAt: 0,
      createdAt: 0,
    };
    const calls: string[] = [];
    const syncService = strictStub<SyncService>("SyncService", {
      async offloadWireImages(messages) {
        calls.push("offload");
        expect(messages).toBe(params.messages);
        if (uploaded) {
          const image = messages[0].images![0];
          image.storage_id = "stored-image";
          delete image.data;
        }
        return uploaded;
      },
      async addPreparedMessages(input) {
        calls.push("send");
        expect(input).toEqual({ ...params, reconcileRemoteExisting: true });
        return { ids: [], inserted: 1 };
      },
    });
    const retryQueue = strictStub<RetryQueue>("RetryQueue", {
      persistNow() {
        calls.push("persist");
        expect(message.images?.[0].storage_id).toBe("stored-image");
        expect(message.images?.[0].data).toBeUndefined();
      },
    });
    expect(
      await executeRetryOperation(operation, {
        syncService,
        retryQueue,
        conversationCache: {},
        pendingMessages: {},
        updateState: () => {
          calls.push("update");
        },
      }),
    ).toBe(true);
    expect(calls).toEqual(
      uploaded
        ? ["offload", "persist", "send", "update"]
        : ["offload", "send", "update"],
    );
  });
}

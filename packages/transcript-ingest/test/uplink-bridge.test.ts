import { expect, test } from "bun:test";
import type { TranscriptAppendWrite } from "@codecast/edge-contract";
import {
  createTranscriptIngestService,
  type SyncTranscriptUplink,
  type TranscriptUplinkBridge,
} from "../src/index";

const write: TranscriptAppendWrite = {
  conversation_id: "conv-1",
  messages: [{ role: "user", message_uuid: "u1", content: "hi" }],
};

function startupReadFailure(message: string, spoolPath?: string) {
  return Object.assign(new Error(message), {
    startupReadFailure: true as const,
    ...(spoolPath ? { spoolPath } : {}),
  });
}

async function waitFor(check: () => boolean, what: string, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function syncTarget() {
  const state: { current?: SyncTranscriptUplink } = {};
  return {
    state,
    target: {
      setTranscriptUplink: (
        uplink: SyncTranscriptUplink | undefined,
        expected?: SyncTranscriptUplink,
      ) => {
        if (!expected || state.current === expected) state.current = uplink;
      },
    },
  };
}

function countingUplink(overrides: Partial<TranscriptUplinkBridge> = {}) {
  const calls = { submit: 0, wait: 0, close: 0 };
  const uplink: TranscriptUplinkBridge = {
    submit: async () => {
      calls.submit++;
      return { status: "applied", inserted: 1, ids: ["id-1"] };
    },
    waitForReplay: async () => {
      calls.wait++;
    },
    close: async () => {
      calls.close++;
    },
    ...overrides,
  };
  return { calls, uplink };
}

test("replays a startup read failure to a binding attached after it", async () => {
  const { calls, uplink } = countingUplink({
    start: async () => {
      throw startupReadFailure("spool unreadable", "/tmp/spool.json");
    },
  });
  const facade = await createTranscriptIngestService({ uplink });
  try {
    await waitFor(() => calls.close === 1, "the uplink to close");
    const { state, target } = syncTarget();
    const reported: Error[] = [];
    await facade.attachBusUplink(target, (error) => reported.push(error));
    expect(state.current).toBeUndefined();
    expect(reported.map((error) => error.message)).toEqual([
      "spool unreadable. Transcript writes fell back to legacy. Spool left for inspection at /tmp/spool.json",
    ]);
    expect(await facade.submitWrite(write)).toEqual({ status: "legacy" });
    expect(calls.submit).toBe(0);
  } finally {
    await facade.dispose();
  }
});

test("reports any other startup error and keeps the uplink in use", async () => {
  const { calls, uplink } = countingUplink({
    start: async () => {
      throw new Error("replay held for conv-9");
    },
  });
  const facade = await createTranscriptIngestService({ uplink });
  try {
    const { state, target } = syncTarget();
    const reported: Error[] = [];
    await facade.attachBusUplink(target, (error) => reported.push(error));
    await waitFor(() => reported.length === 1, "the startup report");
    expect(reported[0]?.message).toBe("replay held for conv-9");
    const bound = state.current!;
    expect(bound).toBeDefined();
    expect(await bound.submit(write)).toEqual({
      status: "applied",
      inserted: 1,
      ids: ["id-1"],
    });
    await bound.waitForReplay("conv-2");
    expect(calls).toEqual({ submit: 1, wait: 1, close: 0 });
    expect(state.current).toBe(bound);
  } finally {
    await facade.dispose();
  }
});

test("a startup read failure in submit detaches and returns the legacy result", async () => {
  const { calls, uplink } = countingUplink({
    submit: async () => {
      calls.submit++;
      throw startupReadFailure("spool unreadable");
    },
  });
  const facade = await createTranscriptIngestService({ uplink });
  try {
    const { state, target } = syncTarget();
    const reported: Error[] = [];
    await facade.attachBusUplink(target, (error) => reported.push(error));
    const bound = state.current!;
    expect(await bound.submit(write)).toEqual({ status: "legacy" });
    await waitFor(() => state.current === undefined, "the detach");
    expect(await bound.submit(write)).toEqual({ status: "legacy" });
    expect(calls.submit).toBe(1);
    expect(calls.close).toBe(1);
    expect(reported.map((error) => error.message)).toEqual([
      "spool unreadable. Transcript writes fell back to legacy",
    ]);
  } finally {
    await facade.dispose();
  }
});

test("a startup read failure in waitForReplay detaches and returns", async () => {
  const { calls, uplink } = countingUplink({
    waitForReplay: async () => {
      calls.wait++;
      throw startupReadFailure("spool unreadable", "/tmp/spool.json");
    },
  });
  const facade = await createTranscriptIngestService({ uplink });
  try {
    const { state, target } = syncTarget();
    const reported: Error[] = [];
    await facade.attachBusUplink(target, (error) => reported.push(error));
    const bound = state.current!;
    expect(await bound.waitForReplay("conv-1")).toBeUndefined();
    await waitFor(() => state.current === undefined, "the detach");
    expect(await bound.submit(write)).toEqual({ status: "legacy" });
    expect(calls).toEqual({ submit: 0, wait: 1, close: 1 });
    expect(reported).toHaveLength(1);
  } finally {
    await facade.dispose();
  }
});

test("an ordinary submit failure reaches the caller and keeps the uplink", async () => {
  const { calls, uplink } = countingUplink({
    submit: async () => {
      calls.submit++;
      throw Object.assign(new Error("backpressure"), {
        retryable: true,
        retryAfterMs: -3,
        spoolPath: "",
      });
    },
  });
  const facade = await createTranscriptIngestService({ uplink });
  try {
    const { state, target } = syncTarget();
    await facade.attachBusUplink(target, () => {});
    const bound = state.current!;
    const failure = await bound.submit(write).then(
      () => undefined,
      (error: Error & { retryable?: boolean; retryAfterMs?: number }) => error,
    );
    expect(failure?.message).toBe("backpressure");
    expect(failure?.retryable).toBe(true);
    expect(failure?.retryAfterMs).toBe(0);
    expect(state.current).toBe(bound);
    expect(calls.close).toBe(0);
  } finally {
    await facade.dispose();
  }
});

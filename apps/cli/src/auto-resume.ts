import type { TitleCache } from "./titleCache.js";
import type { AgentClientId } from "@codecast/agent-clients/agentClients";
import type { ResumeOptions } from "./daemon-commands/dependencies.js";
import { backendSwitchHeld } from "./claudeSdk/switchBackend.js";
import { logDelivery, log } from "./daemon-log.js";
import { shortId } from "./sessionProcessMatcher.js";
import { swapHeld } from "./herdTake.js";
import {
  resumeInFlight,
  resumeInFlightStarted,
  RESUME_IN_FLIGHT_TIMEOUT_MS,
  accountLifecycleGate,
  hibernationInFlight,
  expectedHibernationExits,
  lastResumeAt,
} from "./resume-state.js";
import { resumeAllowed } from "./resume-live-target.js";
import { autoResumeSessionInner } from "./auto-resume-inner.js";
import { resumeHost } from "./resume-host.js";

const resumeTransferCancelledAt = new Map<string, number>();

let resumeTransferEpoch = 0;

export async function autoResumeSession(
  sessionId: string,
  titleCache: TitleCache,
  cwdOverride?: string,
  conversationId?: string,
  agentTypeHint?: AgentClientId,
  opts?: ResumeOptions,
): Promise<boolean> {
  const claudeSdkBackend = resumeHost().claudeSdkBackend();
  // Every automatic resume comes through here. A session on the Claude SDK
  // backend resumes in a host, never in a pane: two processes on one session
  // would both answer.
  // Matched by conversation too: a caller can still hold the session id from before a /clear.
  // A backend switch moving this session is the only thing that may start it until the switch ends.
  if (
    !opts?.duringBackendSwitch &&
    backendSwitchHeld(sessionId, conversationId)
  ) {
    logDelivery(
      `Not resuming ${sessionId.slice(0, 8)}: its backend switch is moving it`,
    );
    return false;
  }
  const sdkConversation =
    claudeSdkBackend?.conversationForSession(sessionId) ??
    (conversationId && claudeSdkBackend?.owns(conversationId)
      ? conversationId
      : undefined);
  if (sdkConversation && claudeSdkBackend) {
    const client = await claudeSdkBackend
      .ensure(sdkConversation, { userInitiated: !!opts?.userInitiated })
      .catch((err) => {
        log(
          `[claude-sdk] not resuming ${shortId(sessionId)}: ${err instanceof Error ? err.message : String(err)}`,
        );
        return null;
      });
    if (!client) return false;
    sessionId = claudeSdkBackend.sessionFor(sdkConversation) ?? sessionId;
    resumeHost().ensureManagedSessionHeartbeat(sessionId);
    return true;
  }
  if (swapHeld(sessionId)) {
    logDelivery(
      `Not resuming ${sessionId.slice(0, 8)}: a herdr take is swapping its agent`,
    );
    return false;
  }
  const existing = resumeInFlight.get(sessionId);
  if (existing) {
    const ageOf = () =>
      Date.now() - (resumeInFlightStarted.get(sessionId) ?? 0);
    for (
      let age = ageOf();
      age < RESUME_IN_FLIGHT_TIMEOUT_MS &&
      resumeInFlight.get(sessionId) === existing;
      age = ageOf()
    ) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          existing,
          new Promise<null>((resolve) => {
            timer = setTimeout(
              () => resolve(null),
              RESUME_IN_FLIGHT_TIMEOUT_MS - age,
            );
          }),
        ]);
        if (result !== null) return result;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    if (resumeInFlight.get(sessionId) === existing) {
      resumeInFlight.delete(sessionId);
      resumeInFlightStarted.delete(sessionId);
    }
    return autoResumeSession(
      sessionId,
      titleCache,
      cwdOverride,
      conversationId,
      agentTypeHint,
      opts,
    );
  }
  let releaseAccountResume: (() => void) | undefined;
  const promise = Promise.resolve().then(async () => {
    const canResume = (): Promise<boolean> =>
      resumeAllowed(sessionId, conversationId, opts);
    if (!(await canResume()) || resumeInFlight.get(sessionId) !== promise)
      return false;
    releaseAccountResume =
      await accountLifecycleGate.acquireResume(agentTypeHint);
    if (resumeInFlight.get(sessionId) !== promise) return false;
    if (!(await canResume()) || resumeInFlight.get(sessionId) !== promise)
      return false;

    const parking = hibernationInFlight.get(sessionId);
    if (parking) {
      parking.cancel();
      await parking.done;
      if (resumeInFlight.get(sessionId) !== promise) return false;
      if (!(await canResume()) || resumeInFlight.get(sessionId) !== promise)
        return false;
    }
    if (resumeInFlight.get(sessionId) !== promise) return false;
    expectedHibernationExits.delete(sessionId);
    const resumeOpts: ResumeOptions = {
      ...opts,
      onProcessSpawned: () => {
        releaseAccountResume?.();
        releaseAccountResume = undefined;
      },
      duringTransfer: async (run) => {
        const held = !!releaseAccountResume;
        releaseAccountResume?.();
        releaseAccountResume = undefined;
        const touch = setInterval(() => {
          if (resumeInFlight.get(sessionId) === promise)
            resumeInFlightStarted.set(sessionId, Date.now());
        }, resumeHost().resumeTransferTouchMs());
        let out;
        try {
          out = await run();
        } finally {
          clearInterval(touch);
        }
        if ((out as unknown) === "cancelled")
          resumeTransferCancelledAt.set(sessionId, ++resumeTransferEpoch);
        if (held)
          releaseAccountResume =
            await accountLifecycleGate.acquireResume(agentTypeHint);
        if (resumeInFlight.get(sessionId) !== promise) return "superseded";
        if (!(await canResume())) return "closed";
        return resumeInFlight.get(sessionId) === promise ? out : "superseded";
      },
    };
    const resumed = await (
      resumeHost().resumeInnerForTests() ?? autoResumeSessionInner
    )(
      sessionId,
      titleCache,
      cwdOverride,
      conversationId,
      agentTypeHint,
      resumeOpts,
    );
    if (resumed && resumeInFlight.get(sessionId) === promise) {
      const refresh = resumeHost().clearHibernationPark(
        sessionId,
        conversationId,
        true,
      );
      if (refresh) await refresh;
    }
    return resumed;
  });
  resumeInFlight.set(sessionId, promise);
  resumeInFlightStarted.set(sessionId, Date.now());
  try {
    return await promise;
  } finally {
    if (resumeInFlight.get(sessionId) === promise) {
      lastResumeAt.set(sessionId, Date.now());
      resumeInFlight.delete(sessionId);
      resumeInFlightStarted.delete(sessionId);
    }
    releaseAccountResume?.();
  }
}

export async function resumeOrRepair(
  sessionId: string,
  resume: () => Promise<boolean>,
  repair: () => Promise<boolean>,
): Promise<"resumed" | "repaired" | "cancelled" | null> {
  const startedAt = resumeTransferEpoch;
  if (await resume()) return "resumed";
  if ((resumeTransferCancelledAt.get(sessionId) ?? 0) > startedAt)
    return "cancelled";
  return (await repair()) ? "repaired" : null;
}

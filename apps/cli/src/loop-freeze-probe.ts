import { managedHeartbeatSessions } from "./resume-state.js";
import { countTrackedFleet } from "./fleetCounts.js";
import { setSlowSyncSink } from "./slowSync.js";
import {
  consumeHangMarker,
  createHangRecorder,
  writeHangMarker,
} from "./daemonMarkers.js";
import { SyncService } from "./syncService.js";
import { SUSPEND_GAP_MIN_MS } from "./suspendClock.js";
import { bootPacingAfter, type BootPacingPlan } from "./bootPacing.js";
import type { LoopFreezeSummary } from "./loopFreezeState.js";
import { defaultConfigDir } from "./config/configDir.js";
import { log, lastLogLine } from "./daemon-log.js";
import { watchdogHost } from "./watchdog-host.js";
import { checkForForcedUpdate } from "./daemon-version-check.js";
import { maybeUpdateDesktopApp } from "./watchdog-reconciliation.js";

const CONFIG_DIR = defaultConfigDir();

// A frozen event loop is invisible after the fact: nothing runs, so nothing
// logs, and the 30s monitor only says "a gap happened". This fine probe ticks
// every 500ms and names the freeze the moment the loop unblocks — how long,
// and how much CPU the process burned meanwhile (near zero = blocked in a
// syscall/child wait; near wall = pinned by our own compute). Paired with the
// per-call [SLOW-SYNC-SPAWN] report from proc.ts, a stall reads as "the loop
// froze 40s, and here are the sync spawns that ran inside it".
const LOOP_FREEZE_PROBE_INTERVAL_MS = 500;

const LOOP_FREEZE_REPORT_MS = 5_000;

// Aggregate JSC sampling-profiler traces into "the functions the loop spent its
// time in", so a freeze report can name the code that pinned it. Counts every
// frame on every stack (not just the leaf): the leaf is often a tiny helper,
// while the frame the reader can act on — the sync sweep driving it — appears
// mid-stack. Self-recursion is deduped per trace so a deep recursive walk
// doesn't count once per level. Exported for tests.
// Rolling ledger of loop freezes so the heartbeat can report how much of the
// last minute the daemon was blocked. The web turns this into an "under load"
// state and the per-message delivery note reads it: a message that has not
// echoed while the loop was frozen 40s of the last 60s is delayed by the
// daemon, not lost by the session, and must not prompt a kill & restart.
// The attribution string travels through the heartbeat, the devices row and the
// web roster signature, which joins fields with "|" and rows with newlines. A
// stack summary carrying either character would corrupt that whole encoding, so
// the ledger is where they get stripped: one place, every consumer safe.
const FREEZE_TOP_MAX_CHARS = 120;

export class LoopFreezeLedger {
  private events: Array<{ at: number; ms: number; top: string }> = [];
  private bootTotalMs = 0;
  private bootTotalCount = 0;
  constructor(
    private readonly windowMs = 60_000,
    private readonly retentionMs = 60 * 60_000,
  ) {}
  record(ms: number, now = Date.now(), top = ""): void {
    this.events.push({ at: now, ms, top });
    this.bootTotalMs += ms;
    this.bootTotalCount += 1;
    this.prune(now);
  }
  /** Total ms the loop was blocked inside the trailing minute. */
  recentMs(now = Date.now()): number {
    this.prune(now);
    const cutoff = now - this.windowMs;
    return this.events.reduce(
      (sum, e) => (e.at >= cutoff ? sum + e.ms : sum),
      0,
    );
  }
  summary(now = Date.now()): LoopFreezeSummary {
    this.prune(now);
    const minuteCutoff = now - this.windowMs;
    let recent = 0;
    let hourMs = 0;
    let hourMaxMs = 0;
    let worstTop = "";
    for (const e of this.events) {
      if (e.at >= minuteCutoff) recent += e.ms;
      hourMs += e.ms;
      // The worst freeze in the hour, not the newest: the biggest one is the
      // one worth acting on, and a newer 6s blip would otherwise hide it.
      if (e.ms >= hourMaxMs) {
        hourMaxMs = e.ms;
        worstTop = e.top;
      }
    }
    return {
      recentMs: recent,
      hourMs,
      hourCount: this.events.length,
      hourMaxMs,
      bootMs: this.bootTotalMs,
      bootCount: this.bootTotalCount,
      top: sanitizeFreezeTop(worstTop),
    };
  }
  private prune(now: number): void {
    const cutoff = now - this.retentionMs;
    while (this.events.length && this.events[0].at < cutoff)
      this.events.shift();
  }
}

function sanitizeFreezeTop(raw: string): string {
  return (raw || "")
    .replace(/[|\r\n]+/g, " ")
    .trim()
    .slice(0, FREEZE_TOP_MAX_CHARS);
}

export const loopFreezes = new LoopFreezeLedger();

export const daemonStartedAt = Date.now();

/** The plan for work that repeats past boot: the boot plan inside its hold,
 * the normal bounds after. One-shot boot steps read `bootPacing` directly. */
export const bootPacingNow = (): BootPacingPlan =>
  bootPacingAfter(watchdogHost().bootPacing(), Date.now() - daemonStartedAt);

// A probe tick that lands minutes late with almost no CPU burned is the machine
// having been asleep, not the loop being pinned: a closed lid yields a 15-minute
// gap with ~6ms of CPU, while a loop genuinely blocked on a busy disk still
// accrues tens of ms per second churning between syscalls (the 42s walk freeze
// of 2026-09-02 burned 928ms). Counting a suspend as a freeze lit "daemon under
// load" for a minute after every wake, about 30 times a day on a laptop, over a
// daemon that was doing nothing wrong.
// The floor is SUSPEND_GAP_MIN_MS, the same one the tick monitor uses.
export const SUSPEND_CPU_RATE = 0.005;

export function isSuspendGap(lateMs: number, cpuMs: number): boolean {
  return lateMs >= SUSPEND_GAP_MIN_MS && cpuMs < lateMs * SUSPEND_CPU_RATE;
}

export function classifyLoopGap(
  wallLateMs: number,
  monoLateMs: number,
  _cpuMs: number,
): { kind: "freeze" | "suspend"; freezeMs: number } {
  const blockedMs = Math.max(0, Math.min(wallLateMs, monoLateMs));
  return blockedMs < LOOP_FREEZE_REPORT_MS
    ? { kind: "suspend", freezeMs: 0 }
    : { kind: "freeze", freezeMs: blockedMs };
}

export function summarizeSamplingTraces(raw: unknown, top = 5): string {
  let parsed: any = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return "";
    }
  }
  const traces: any[] = Array.isArray(parsed?.traces) ? parsed.traces : [];
  if (traces.length === 0) return "";
  const counts = new Map<string, number>();
  for (const t of traces) {
    const seen = new Set<string>();
    for (const f of t?.frames ?? []) {
      const name = f?.name || "(anonymous)";
      const url =
        typeof f?.sourceURL === "string"
          ? f.sourceURL.split("/").slice(-1)[0]
          : "";
      const key = url ? `${name}@${url}:${f?.line ?? "?"}` : name;
      if (seen.has(key)) continue;
      seen.add(key);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, top)
    .map(([key, n]) => `${key} ${Math.round((n / traces.length) * 100)}%`)
    .join(", ");
}

function startLoopFreezeProbe(): NodeJS.Timeout {
  // One sink for both sync spawns and sync filesystem work (slowSync.ts).
  setSlowSyncSink((message) => log(message));
  // A hang the PREVIOUS daemon measured outlives the process that suffered it:
  // consume the marker here, at the one place that understands it, and park it
  // in the state file so `swarm health` and `swarm doctor` can report the stall
  // even when the daemon that hung was killed and never spoke again.
  try {
    const priorHang = consumeHangMarker(CONFIG_DIR);
    if (priorHang) {
      log(
        `[HANG-MARKER] previous daemon (pid ${priorHang.pid}) was silent for ` +
          `${Math.round(priorHang.unresponsive_ms / 1000)}s; ` +
          `${priorHang.self_recovered ? "loop resumed on its own" : "loop never resumed"}` +
          `${priorHang.hot_stacks ? `; hot stacks: ${priorHang.hot_stacks}` : ""}`,
      );
      watchdogHost().saveDaemonState({ lastHang: priorHang });
    }
  } catch {}
  // JSC's sampling profiler runs on its own thread, so it keeps collecting JS
  // stacks even while the event loop is pinned — exactly the window nothing
  // else can observe. Draining the buffer every tick keeps it bounded; when a
  // tick arrives late, the drained traces cover the freeze and name the code.
  let drainTraces: (() => unknown) | null = null;
  // darwin only: startSamplingProfiler SEGFAULTS bun on Linux (verified on
  // 1.3.14 and 1.4.0, x64 — a native crash the try/catch cannot contain, which
  // killed the remote daemon 300ms into every boot). The freeze probe below
  // still runs without it; it just cannot name the code that pinned the loop.
  if (process.platform === "darwin") {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const jsc = require("bun:jsc");
      jsc.startSamplingProfiler(process.env.TMPDIR || "/tmp");
      drainTraces = () => jsc.samplingProfilerStackTraces();
      drainTraces(); // discard everything sampled before the probe started
    } catch {}
  }
  let lastProbe = Date.now();
  // Monotonic twin of lastProbe. performance.now() is frozen while the machine
  // is suspended, so comparing the two clocks tells a sleep from a freeze
  // without depending on the CPU counter (see classifyLoopGap).
  let lastProbeMono = performance.now();
  let lastCpu = process.cpuUsage();
  // Snapshot of lastLogLine at the previous tick: the newest line written
  // before the loop stopped ticking. (Reading lastLogLine at report time would
  // name whatever logged first AFTER the freeze — the wrong side of it.)
  let logAtLastProbe = lastLogLine;
  // The marker for a hang this daemon is living through. Written the moment the
  // probe measures HANG_MARKER_THRESHOLD_MS of silence and rewritten only after
  // the loop has ticked normally for HANG_SELF_RECOVERED_AFTER_MS — a daemon
  // that resumes for one tick and re-wedges (or is SIGKILLed by the watchdog in
  // that window) leaves the marker saying it never recovered, which is exactly
  // the case the kill was aimed at.
  const hangRecorder = createHangRecorder({
    write: (marker) => writeHangMarker(marker, CONFIG_DIR),
  });
  const t = setInterval(() => {
    const now = Date.now();
    const nowMono = performance.now();
    const late = now - lastProbe - LOOP_FREEZE_PROBE_INTERVAL_MS;
    const monoLate = nowMono - lastProbeMono - LOOP_FREEZE_PROBE_INTERVAL_MS;
    const cpu = process.cpuUsage(lastCpu);
    lastProbe = now;
    lastProbeMono = nowMono;
    lastCpu = process.cpuUsage();
    let traces: unknown = null;
    try {
      traces = drainTraces?.();
    } catch {}
    if (late >= LOOP_FREEZE_REPORT_MS) {
      const cpuMs = Math.round((cpu.user + cpu.system) / 1000);
      const hot = summarizeSamplingTraces(traces);
      const verdict = classifyLoopGap(late, monoLate, cpuMs);
      const suspend = verdict.kind === "suspend";
      if (!suspend) loopFreezes.record(verdict.freezeMs, now, hot);
      const reported = suspend ? late : verdict.freezeMs;
      log(
        `[LOOP-FREEZE] event loop blocked ${Math.round(reported / 1000)}s (${cpuMs}ms CPU during the freeze${suspend ? `; machine was suspended, not counted as load (wall ${Math.round(late / 1000)}s, loop ${Math.round(Math.max(0, monoLate) / 1000)}s)` : ""}); ` +
          `last log before it: ${logAtLastProbe}${hot ? `; hot stacks: ${hot}` : ""}`,
      );
      // Everything here rests on performance.now() stopping while the machine
      // is suspended. If it does not, a dark wake reaches this branch as an
      // ordinary freeze and inflates the hour budget straight into the alert,
      // and the line above would never say so: only the suspend branch prints
      // the two clocks. So the freeze branch prints them too, on its own line
      // so the parser in bench/logReport.ts keeps matching the line above byte
      // for byte. Two numbers far apart prove the assumption holds; two numbers
      // that track each other through a laptop sleep disprove it.
      if (!suspend) {
        log(
          `[LOOP-FREEZE-CLOCKS] wall ${Math.round(late)}ms, loop ${Math.round(Math.max(0, monoLate))}ms, cpu ${cpuMs}ms`,
        );
        // A freeze long enough to matter to the watchdog leaves a file behind:
        // the log line above dies with the log, and a daemon killed inside the
        // stall never reports anything at all (daemonMarkers.ts).
        if (hangRecorder.observeFreeze(verdict.freezeMs, now, hot)) {
          log(
            `[HANG-MARKER] recorded ${Math.round(verdict.freezeMs / 1000)}s of loop silence for the next boot`,
          );
        }
      }
    } else {
      hangRecorder.observeHealthyTick(now);
    }
    logAtLastProbe = lastLogLine;
  }, LOOP_FREEZE_PROBE_INTERVAL_MS);
  t.unref?.();
  return t;
}

export function startEventLoopMonitor(): NodeJS.Timeout {
  let lastTickTime = Date.now();
  // Monotonic twin of lastTickTime: it stops while the machine is suspended, so
  // the pair tells a wake from a freeze (see classifyTickGap).
  let lastTickMono = performance.now();
  let lastTickCpu = process.cpuUsage();
  startLoopFreezeProbe();

  return setInterval(() => {
    const now = Date.now();
    const nowMono = performance.now();
    const elapsed = now - lastTickTime;
    const monoElapsed = nowMono - lastTickMono;
    lastTickTime = now;
    lastTickMono = nowMono;
    const cpuDelta = process.cpuUsage(lastTickCpu);
    lastTickCpu = process.cpuUsage();

    watchdogHost().saveDaemonState({
      lastHeartbeatTick: now,
      loopFreeze: { ...loopFreezes.summary(now), at: now },
      fleetCounts: countTrackedFleet(
        managedHeartbeatSessions,
        watchdogHost().hibernatedSessions(),
        now,
      ),
    });
    watchdogHost().setLastEventLoopTick(now);
    watchdogHost().setLastEventLoopTickMono(performance.now());

    if (elapsed > watchdogHost().EVENT_LOOP_LAG_THRESHOLD_MS()) {
      // Only a genuine suspend gets recovery. A busy stall means the loop was
      // pinned by our own synchronous work; firing the recovery sweep here is what
      // used to turn one stall into a self-sustaining freeze loop (see
      // classifyTickGap). The watcher never died during a stall — the process was
      // running the whole time — so there is nothing to recover.
      const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;
      // Two independent questions. A pure stall (both clocks agree) gets no
      // recovery: the watcher never died, the process was running the whole
      // time, and the sweep recovery fires is itself the kind of work that pins
      // the loop. A window that also holds a suspend gets recovery whatever the
      // stall verdict says, because the FSEvents stream really can go silent
      // across a sleep and only the sweep brings it back.
      const { stalled, recover } = watchdogHost().classifyTickWindow(
        elapsed,
        cpuMs,
        monoElapsed,
      );
      if (stalled) {
        watchdogHost().logLifecycle(
          "event_loop_stall",
          `Event loop pinned for ${Math.round(Math.min(elapsed, monoElapsed) / 1000)}s of loop time (${Math.round(elapsed / 1000)}s wall, ${Math.round(cpuMs / 1000)}s CPU)${recover ? "" : ", skipping wake recovery"}`,
        );
      }
      if (!recover) return;
      watchdogHost().logLifecycle(
        "wake_detected",
        `System was suspended for ${Math.round(elapsed / 1000)}s, recovering`,
      );
      // Re-arm to `now` so the watchdog's 60-min idle path doesn't also fire a
      // redundant restart in the gap before recovery completes. We no longer rely
      // on that path as the safety net: the watcher's FSEvents stream can go silent
      // across a sleep WITHOUT erroring, and a frequently-woken laptop never
      // accumulates a continuous idle hour for the watchdog to notice. Instead drive
      // recovery directly — restart the watcher and sweep for unsynced files. The
      // handler re-arms lastWatcherEventTime again after a successful restart. Null
      // only during early boot, before config/caches/watcher are wired.
      watchdogHost().setLastWatcherEventTime(now);
      watchdogHost().wakeRecoveryHandler()?.();
    }
  }, watchdogHost().EVENT_LOOP_CHECK_INTERVAL_MS());
}

export function startVersionChecker(syncService: SyncService): NodeJS.Timeout {
  checkForForcedUpdate(syncService);
  maybeUpdateDesktopApp(syncService);

  return setInterval(() => {
    checkForForcedUpdate(syncService);
    maybeUpdateDesktopApp(syncService);
  }, watchdogHost().VERSION_CHECK_INTERVAL_MS());
}

export interface AnalyticsSink {
  track(event: string, properties?: Record<string, unknown>): void;
  captureError(error: Error, context?: Record<string, unknown>): void;
  keepReplay?(reason: string): void;
}

export const SINK_BUFFER_LIMIT = 50;

let current: AnalyticsSink | null = null;
let held: Array<(sink: AnalyticsSink) => void> = [];

function send(call: (sink: AnalyticsSink) => void): void {
  if (current) {
    call(current);
    return;
  }
  if (held.length >= SINK_BUFFER_LIMIT) held.shift();
  held.push(call);
}

export function setAnalyticsSink(sink: AnalyticsSink): void {
  current = sink;
  const queued = held;
  held = [];
  for (const call of queued) {
    try {
      call(sink);
    } catch {}
  }
}

export function getAnalyticsSink(): AnalyticsSink | null {
  return current;
}

export function trackViaSink(event: string, properties?: Record<string, unknown>): void {
  send((sink) => sink.track(event, properties));
}

export function captureErrorViaSink(error: Error, context?: Record<string, unknown>): void {
  send((sink) => sink.captureError(error, context));
}

export function keepReplayViaSink(reason: string): void {
  send((sink) => sink.keepReplay?.(reason));
}

export function _resetSinkForTests(): void {
  current = null;
  held = [];
}

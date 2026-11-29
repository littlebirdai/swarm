import {
  type BeginResult,
  type RunnerBatch,
  type RunnerIo,
  type RunnerRow,
} from "./runner.js";

export type Call = [string, ...unknown[]];

export function row(over: Partial<RunnerRow> = {}): RunnerRow {
  return {
    migration_id: "m1",
    conversation_id: "c1",
    session_id: "s1",
    title: "A",
    short_id: "aaaaaaa",
    direction: "to_cloud",
    from_device_id: "laptop",
    to_device_id: "box",
    status: "queued",
    position: 0,
    source_path: null,
    destination_path: null,
    ...over,
  };
}

export function facts(
  over: Partial<Extract<BeginResult, { ok: true }>> = {},
): Extract<BeginResult, { ok: true }> {
  return {
    ok: true,
    conversation_id: "c1",
    session_id: "s1",
    direction: "to_cloud",
    owner_device_id: "laptop",
    owner_is_remote: false,
    owner_online: true,
    owner_label: "MacBook",
    to_device_id: "box",
    to_label: "Linux box",
    project_path: "/Users/me/src/repo/.codecast/worktrees/a",
    git_root: "/Users/me/src/repo",
    git_remote_url: null,
    worktree_name: "a",
    worktree_branch: "feat",
    agent_status: null,
    title: "A",
    ...over,
  };
}

export function world(opts: {
  batch?: Partial<RunnerBatch>;
  rows?: RunnerRow[];
  begin?: Record<string, BeginResult>;
  statuses?: string[];
  quiesceResults?: Array<
    | {
        quiesced: boolean;
        reason?: string;
        had_pane?: boolean;
        outside?: Array<{ pid: number; name: string; via?: string }>;
      }
    | { error: string }
  >;
  resumeError?: string | null;
  resumeNeverExecutes?: boolean;
  transferError?: string;
  hostLoginGap?: string;
  hostCastGap?: string;
  hostRoom?: { refuse?: string; small?: string };
  rehearsalBlockers?: string[];
  rehearsalMissing?: string[];
  rehearsalError?: string;
  cancelAfterPolls?: number;
  deviceOnline?: boolean;
}) {
  const calls: Call[] = [];
  let now = 1_000_000;
  const statuses = [...(opts.statuses ?? [])];
  const quiesce = [...(opts.quiesceResults ?? [{ quiesced: true }])];
  const commands = new Map<
    string,
    { executed_at: number | null; result: string | null; error: string | null }
  >();
  let commandSeq = 0;
  let polls = 0;
  const rows = opts.rows ?? [row()];
  const batch: RunnerBatch = {
    batch_id: "mg-test",
    to_device_id: "box",
    cancelled_at: null,
    wait_for_idle_ms: 10 * 60_000,
    concurrency: 1,
    rows,
    ...(opts.batch ?? {}),
  };
  const io: RunnerIo = {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
      calls.push(["sleep", ms]);
    },
    log: (line) => {
      calls.push(["log", line]);
    },
    deviceId: () => "laptop",
    loadBatch: async () => batch,
    begin: async (id) => {
      calls.push(["begin", id]);
      return (
        opts.begin?.[id] ?? facts({ agent_status: statuses.shift() ?? null })
      );
    },
    facts: async (id) => {
      calls.push(["facts", id]);
      polls++;
      return {
        status: "waiting_idle",
        batch_cancelled:
          opts.cancelAfterPolls !== undefined && polls >= opts.cancelAfterPolls,
        owner_device_id: "laptop",
        owner_online: true,
        agent_status: statuses.length ? statuses.shift()! : null,
        fenced: true,
      };
    },
    report: async (id, patch) => {
      calls.push(["report", id, patch.status, patch.stage]);
    },
    enqueueQuiesce: async (id, mode) => {
      calls.push(["quiesce", id, mode]);
      const cmdId = `q${++commandSeq}`;
      const r = quiesce.shift() ?? { quiesced: true };
      commands.set(
        cmdId,
        "error" in r
          ? { executed_at: now + 1, result: null, error: r.error }
          : { executed_at: now + 1, result: JSON.stringify(r), error: null },
      );
      return { command_id: cmdId, target_device_id: "laptop" };
    },
    commandStatus: async (cmdId) => {
      calls.push(["commandStatus", cmdId]);
      return commands.get(cmdId) ?? null;
    },
    finish: async (id, args) => {
      calls.push(["finish", id, args]);
      const cmdId = `r${++commandSeq}`;
      commands.set(
        cmdId,
        opts.resumeNeverExecutes
          ? { executed_at: null, result: null, error: null }
          : {
              executed_at: now + 1,
              result: "{}",
              error: opts.resumeError ?? null,
            },
      );
      return { ok: true, resume_command_id: cmdId };
    },
    confirm: async (id, ok, detail) => {
      calls.push(["confirm", id, ok, detail?.error ?? detail?.stage]);
    },
    fail: async (id, error, cancelled, restore) => {
      calls.push(["fail", id, error, !!cancelled]);
      if (restore) calls.push(["restore", id]);
    },
    sendNotice: async (convId, text) => {
      calls.push(["notice", convId, text]);
    },
    deviceOnline: async (d) => {
      calls.push(["deviceOnline", d]);
      return opts.deviceOnline ?? true;
    },
    prepareHost: async (d) => {
      calls.push(["prepareHost", d]);
    },
    hostLoginGap: async () => opts.hostLoginGap ?? null,
    hostCastGap: async () => opts.hostCastGap ?? null,
    hostRoom: async () => opts.hostRoom ?? {},
    rehearse: async (f, bring) => {
      calls.push(["rehearse", bring]);
      if (opts.rehearsalError) throw new Error(opts.rehearsalError);
      return {
        session_id: f.session_id,
        destination_id: f.to_device_id,
        at: now,
        blockers: opts.rehearsalBlockers ?? [],
        transfer: { method: "git" },
        missing: (opts.rehearsalMissing ?? []).map((p) => ({
          path: p,
          kind: "folder",
          writes: 1,
          uses: 0,
        })),
        services: [],
        tools: { missing: [], installs: [] },
        machine: [],
      };
    },
    transferToCloud: async (f, o) => {
      calls.push(["transferToCloud", f.session_id, o.skipTree, o.pushedHead]);
      if (o.bring.length) calls.push(["bring", o.bring]);
      if (opts.transferError) throw new Error(opts.transferError);
      return {
        destinationPath: `/home/ubuntu/work/${f.worktree_name}`,
        gitRoot: `/home/ubuntu/work/${f.worktree_name}`,
        sourcePath: f.project_path!,
        verification: "heads match",
        localCwd: f.project_path!,
        ...(o.skipTree ? {} : { pushedHead: `snap-${f.session_id}` }),
      };
    },
    transferToLocal: async (f) => {
      calls.push(["transferToLocal", f.session_id]);
      if (opts.transferError) throw new Error(opts.transferError);
      return {
        destinationPath: `/Users/me/src/repo/.codecast/worktrees/${f.worktree_name}`,
        sourcePath: f.project_path!,
        verification: "pulled",
      };
    },
    notice: (_f, _t, stopped, rehearsal) => {
      calls.push(["noticeFacts", stopped]);
      if (rehearsal?.missing.length)
        calls.push(["noticeMissing", rehearsal.missing.map((m) => m.path)]);
      return "you moved";
    },
  };
  const kinds = () =>
    calls
      .filter(
        (c) =>
          ![
            "log",
            "sleep",
            "commandStatus",
            "noticeFacts",
            "noticeMissing",
            "rehearse",
            "bring",
          ].includes(c[0] as string) &&
          !(c[0] === "report" && c[3] === "rehearsing the move"),
      )
      .map((c) => c[0]);
  return { io, batch, calls, kinds, clock: () => now };
}

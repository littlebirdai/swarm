import type { SwitchLedger } from "./ConsequentialSwitch";

export function brokerCallApproveLedger(r: {
  server: string;
  host: string;
  tool: string;
  workspace: string;
  expiresIn: string;
}): SwitchLedger {
  return {
    name: "Approve call",
    subject: `${r.server} · ${r.tool}`,
    shift: null,
    figures: [{ value: r.expiresIn, label: "until it expires" }],
    rows: [
      { k: "Sends", v: `${r.tool} to ${r.host}`, tone: "warn" },
      { k: "Workspace", v: r.workspace },
      { k: "Credential", v: "held by codecast", tone: "ok" },
      { k: "To undo", v: `in ${r.server} itself` },
    ],
    confirm: "Approve",
    keep: "Not yet",
  };
}

export function brokerConnectionActivateLedger(r: {
  server: string;
  host: string;
  workspace: string;
  readTools: number;
}): SwitchLedger {
  return {
    name: "Activate server",
    subject: r.server,
    shift: ["Off", "Active"],
    figures: [
      { value: String(r.readTools), label: "tools run without asking" },
    ],
    rows: [
      { k: "Reaches", v: r.host, tone: "warn" },
      { k: "Workspace", v: r.workspace },
      { k: "Other tools", v: "wait for approval", tone: "ok" },
      { k: "Credential", v: "held by codecast", tone: "ok" },
    ],
    stop: "Suspend",
    confirm: "Activate",
  };
}

export function brokerConnectionRevokeLedger(r: {
  server: string;
  host: string;
  workspace: string;
  pending: number;
}): SwitchLedger {
  return {
    name: "Revoke server",
    subject: r.server,
    shift: null,
    figures: [
      {
        value: String(r.pending),
        label: "held calls end",
        ...(r.pending ? { tone: "warn" as const } : {}),
      },
    ],
    rows: [
      { k: "Ends", v: `agent access to ${r.host}`, tone: "warn" },
      { k: "Workspace", v: r.workspace },
      { k: "To undo", v: "add the server again" },
    ],
    confirm: "Revoke",
    keep: "Keep it",
  };
}

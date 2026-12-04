import type {
  CloudHostAction,
  CloudHostSize,
} from "@codecast/cloud-hosts/cloudHostReport";
import { cleanReservationPurpose } from "@codecast/cloud-hosts/cloudPlacement";
import type {
  LocalMirrorMode,
  MirrorResolve,
} from "@codecast/cloud-hosts/localMirror";
import {
  settingsAfterSnippet,
  type DeviceSnippetChange,
} from "@codecast/agent-clients/harnessHooks";
import type { ResourceOffloadIntent } from "@codecast/machines/resourceOffloadIntent";
import {
  managedIdsAfter,
  type ProviderKeyCommand,
} from "@codecast/provider-keys/providerKeyCrypto";
import { isDraft, original } from "mutative";
import type { MachineCandidate } from "@codecast/machines/machine-picker";
import type {
  MigrationBatch,
  MigrationCandidate,
} from "@codecast/machines/migration-plan";
import type { RehearsalRow } from "@codecast/machines/moveRehearsal";
import { settingsDataKey } from "@codecast/inbox/settings-data";
import {
  pendingJoinRow,
  type TeamMachine,
} from "@codecast/machines/team-machines";
import { action, asyncAction, sync } from "../mutative-middleware";
import {
  cancelResourceBatch,
  requeueMigrationBatch,
  resourceOffloadStubs,
} from "../resource-offload-actions";
import { valueEqual } from "../same-value";
import { stampSessionCommand } from "../session-command-stamp";

export type AccountSwitchArgs = {
  profile?: string;
  email?: string;
  device_id?: string;
  continue_blocked?: boolean;
  include_subagents?: boolean;
  continue_client_ids?: Record<string, string>;
  conversation_ids?: string[];
};

export type DevicesSliceState = {
  machineRoster: MachineCandidate[];
  machineRosterLive: boolean;
  localDevice: { viewer: string; deviceId: string } | null;
  teamMachines: TeamMachine[];
  migrationCandidates: MigrationCandidate[] | null;
  migrationBatches: MigrationBatch[] | null;
  moveRehearsals: RehearsalRow[] | null;
  peerTransferCancels: Record<string, number>;
};

type AdoptArgs = {
  conversation_id: string;
  target_agent: string;
  target_transport: string;
  retry?: boolean;
};

export type DevicesSliceActions = {
  setMachineRoster: (devices: MachineCandidate[]) => void;
  setTeamMachines: (rows: TeamMachine[]) => void;
  joinTeamMachine: (hostId: string, opts?: { linux_user?: string }) => void;
  removeTeamMachineMember: (memberId: string) => void;
  renameTeamMachine: (hostId: string, name: string) => void;
  unregisterTeamMachine: (hostId: string) => void;
  removeMachines: (deviceIds: string[]) => void;
  setLocalMirror: (
    conversationId: string,
    enable: boolean,
    deviceId?: string,
    opts?: {
      overwrite?: boolean;
      mode?: LocalMirrorMode;
      resolve?: MirrorResolve;
    },
  ) => void;
  cloudHostAction: (
    hostDeviceId: string,
    action: CloudHostAction,
    arg?: string,
  ) => void;
  setCloudAutoscale: (
    hostDeviceId: string,
    policy: {
      enabled: boolean;
      max_extra: number;
      size: CloudHostSize;
    },
  ) => void;
  setDeviceShares: (deviceId: string, teamIds: string[]) => void;
  setDeviceReservation: (deviceId: string, purpose: string) => void;
  setDeviceDirectLinks: (deviceId: string, enabled: boolean) => void;
  setDeviceAppearance: (
    deviceId: string,
    change: { display_name?: string; icon?: string; icon_color?: string },
    ownerUserId?: string,
  ) => void;
  setAccountDevices: (email: string, deviceIds: string[] | null) => void;
  setAccountShares: (
    deviceId: string,
    email: string,
    teamIds: string[],
  ) => void;
  setDeviceSnippet: (
    deviceId: string,
    change: DeviceSnippetChange,
  ) => Promise<unknown>;
  requestDeviceUpdate: (deviceId: string) => Promise<unknown>;
  setProviderKey: (
    deviceId: string,
    change: ProviderKeyCommand,
  ) => Promise<{ command_id?: string } | undefined>;
  revokeEnrollmentToken: (teamId: string, tokenId: string) => void;
  revokeDeviceEnrollment: (teamId: string, enrollmentId: string) => void;
  restoreDeviceEnrollment: (teamId: string, enrollmentId: string) => void;
  startResourceOffload: (args: ResourceOffloadIntent) => Promise<any>;
  requestMoveRehearsals: (args: {
    request_id: string;
    source_device_id: string;
    selections: Array<{
      conversation_id: string;
      session_id: string;
      destination_id: string;
    }>;
  }) => Promise<any>;
  cancelResourceOffload: (batchId: string) => Promise<any>;
  retryMigrationBatch: (batchId: string) => Promise<any>;
  setSessionBackground: (
    deviceId: string,
    sessionId: string,
    background: boolean,
  ) => Promise<any>;
  moveSessionToDevice: (
    requestId: string,
    convId: string,
    toDeviceId: string,
    toRemote: boolean,
    toLabel?: string,
  ) => Promise<any>;
  requestAdopt: (args: AdoptArgs) => Promise<{ ok: boolean } | undefined>;
  dismissAdoptFailure: (
    conversationId: string,
  ) => Promise<{ ok: boolean } | undefined>;
  forceSessionMove: (
    requestId: string,
    conversationId: string,
    epoch: number,
    deviceId: string,
    label: string,
    acknowledged: true,
    retryFailedMove?: { move_id: string; revision: number },
  ) => Promise<string | undefined>;
  cancelSessionMove: (
    requestId: string,
    conversationId: string,
    moveId: string,
  ) => Promise<boolean | undefined>;
  chooseSessionMoveDestination: (
    requestId: string,
    conversationId: string,
    epoch: number,
    deviceId: string,
    failedMove: { move_id: string; revision: number },
  ) => Promise<string | undefined>;
  requestAccountSwitch: (
    requestId: string,
    args: AccountSwitchArgs,
    intent?: { profile?: string; email?: string },
  ) => Promise<any>;
  cancelPeerTransfer: (id: string, startedAt: number) => void;
  dismissPeerTransfer: (id: string, startedAt: number) => void;
};

export type DevicesSlice = DevicesSliceState & DevicesSliceActions;

type DevicesDraft = {
  machineRoster: MachineCandidate[];
  machineRosterLive: boolean;
  localDevice: { viewer: string; deviceId: string } | null;
  teamMachines: TeamMachine[];
  migrationCandidates: MigrationCandidate[] | null;
  migrationBatches: MigrationBatch[] | null;
  moveRehearsals: RehearsalRow[] | null;
  peerTransferCancels: Record<string, number>;
  currentUser: { _id?: string; name?: string } | null;
  sessions: Record<string, any>;
  conversations: Record<string, any>;
  settingsData: Record<string, any>;
  accountPool: Record<string, any>;
  machineResources: Record<string, any>;
  sessionCommands: Record<string, any>;
};

function findMachine(draft: DevicesDraft, deviceId: string): any {
  return draft.machineRoster.find((d) => d.device_id === deviceId);
}

function setManagedDeviceStatus(
  draft: DevicesDraft,
  teamId: string,
  enrollmentId: string,
  status: "revoked" | "pending",
): void {
  const key = settingsDataKey(
    "managedDevices",
    (draft.currentUser as any)?._id,
    teamId,
  );
  const device = key
    ? (draft.settingsData as any)[key]?.value?.devices?.find(
        (d: any) => String(d._id) === enrollmentId,
      )
    : undefined;
  if (device) device.status = status;
}

export function createDevicesSlice(): DevicesSlice {
  return {
    machineRoster: [],
    machineRosterLive: false,
    localDevice: null,
    teamMachines: [],
    migrationCandidates: null,
    migrationBatches: null,
    moveRehearsals: null,
    peerTransferCancels: {},

    setMachineRoster: sync(function (
      this: DevicesDraft,
      devices: MachineCandidate[],
    ) {
      const prev = ((isDraft(this) ? original(this) : this) as any)
        .machineRoster as MachineCandidate[] | undefined;
      const prevById = new Map(
        (Array.isArray(prev) ? prev : []).map((d) => [d?.device_id, d]),
      );
      let changed = !Array.isArray(prev) || prev.length !== devices.length;
      const next = devices.map((device, i) => {
        const old = prevById.get(device?.device_id);
        const kept = old && valueEqual(old, device) ? old : device;
        if (!changed && prev![i] !== kept) changed = true;
        return kept;
      });
      if (changed) this.machineRoster = next;
      if (!this.machineRosterLive) this.machineRosterLive = true;
    }) as DevicesSliceActions["setMachineRoster"],

    setTeamMachines: sync(function (this: DevicesDraft, rows: TeamMachine[]) {
      this.teamMachines = rows;
    }) as DevicesSliceActions["setTeamMachines"],

    joinTeamMachine: action(function (
      this: DevicesDraft,
      hostId: string,
      _opts?: { linux_user?: string },
    ) {
      const host = this.teamMachines.find((h) => h._id === hostId);
      const me = this.currentUser?._id;
      if (!host || !me) return;
      const mine = host.members.find((m) => m.user_id === me && !m.is_admin);
      if (mine)
        Object.assign(mine, {
          status: "joining",
          step: "queued",
          error: undefined,
          stalled: false,
        });
      else
        host.members.push(pendingJoinRow(me, this.currentUser?.name ?? "You"));
    }) as DevicesSliceActions["joinTeamMachine"],

    removeTeamMachineMember: action(function (
      this: DevicesDraft,
      memberId: string,
    ) {
      for (const host of this.teamMachines) {
        const m = host.members.find((r) => r._id === memberId);
        if (m)
          Object.assign(m, {
            status: "removing",
            step: undefined,
            error: undefined,
          });
      }
    }) as DevicesSliceActions["removeTeamMachineMember"],

    renameTeamMachine: action(function (
      this: DevicesDraft,
      hostId: string,
      name: string,
    ) {
      const host = this.teamMachines.find((h) => h._id === hostId);
      if (host) host.name = name.trim();
    }) as DevicesSliceActions["renameTeamMachine"],

    unregisterTeamMachine: action(function (
      this: DevicesDraft,
      hostId: string,
    ) {
      this.teamMachines = this.teamMachines.filter((h) => h._id !== hostId);
    }) as DevicesSliceActions["unregisterTeamMachine"],

    removeMachines: action(function (this: DevicesDraft, deviceIds: string[]) {
      const gone = new Set(deviceIds);
      this.machineRoster = this.machineRoster.filter(
        (d) => !gone.has(d.device_id),
      );
    }) as DevicesSliceActions["removeMachines"],

    setLocalMirror: action(function (
      this: DevicesDraft,
      conversationId: string,
      enable: boolean,
      deviceId?: string,
      opts?: {
        overwrite?: boolean;
        mode?: LocalMirrorMode;
        resolve?: MirrorResolve;
      },
    ) {
      const now = Date.now();
      for (const row of [
        this.sessions[conversationId],
        this.conversations[conversationId],
      ] as any[]) {
        if (!row) continue;
        const m = row.local_mirror;
        if (
          enable &&
          m &&
          m.status !== "stopping" &&
          !opts?.overwrite &&
          (opts?.mode || opts?.resolve)
        ) {
          const conflicts = opts.resolve
            ? opts.resolve.paths
              ? (m.conflicts ?? []).filter(
                  (p: string) => !opts.resolve!.paths!.includes(p),
                )
              : []
            : m.conflicts;
          row.local_mirror = {
            ...m,
            ...(opts.mode ? { mode: opts.mode } : {}),
            conflicts,
            ...(opts.resolve && !conflicts?.length && m.status === "conflict"
              ? { status: "live" }
              : {}),
            at: now,
          };
          continue;
        }
        row.local_mirror = enable
          ? {
              ...(m?.device_id === (deviceId ?? m?.device_id) ? m : {}),
              device_id: deviceId ?? m?.device_id ?? "",
              status: "starting",
              ...(opts?.mode ? { mode: opts.mode } : {}),
              files: undefined,
              conflicts: undefined,
              error: undefined,
              at: now,
            }
          : m && m.status !== "stopping"
            ? { ...m, status: "stopping", at: now }
            : null;
      }
    }) as DevicesSliceActions["setLocalMirror"],

    cloudHostAction: action(function (
      this: DevicesDraft,
      hostDeviceId: string,
      act: CloudHostAction,
      arg?: string,
    ) {
      const row = findMachine(this, hostDeviceId);
      if (!row?.cloud_host) return;
      row.cloud_host.last_action = {
        action: act,
        status: "running",
        at: Date.now(),
      };
      if (act === "delete_image")
        row.cloud_host.images = row.cloud_host.images.filter(
          (i: { id: string }) => i.id !== arg,
        );
    }) as DevicesSliceActions["cloudHostAction"],

    setCloudAutoscale: action(function (
      this: DevicesDraft,
      hostDeviceId: string,
      policy: {
        enabled: boolean;
        max_extra: number;
        size: CloudHostSize;
      },
    ) {
      const row = findMachine(this, hostDeviceId);
      if (row) row.cloud_autoscale = { ...policy, at: Date.now() };
    }) as DevicesSliceActions["setCloudAutoscale"],

    setDeviceShares: action(function (
      this: DevicesDraft,
      deviceId: string,
      teamIds: string[],
    ) {
      const row = findMachine(this, deviceId);
      if (row) row.shared_team_ids = [...teamIds].sort();
    }) as DevicesSliceActions["setDeviceShares"],

    setDeviceReservation: action(function (
      this: DevicesDraft,
      deviceId: string,
      purpose: string,
    ) {
      const row = findMachine(this, deviceId);
      if (row) row.reserved_for = cleanReservationPurpose(purpose) ?? undefined;
    }) as DevicesSliceActions["setDeviceReservation"],

    setDeviceDirectLinks: action(function (
      this: DevicesDraft,
      deviceId: string,
      enabled: boolean,
    ) {
      const row = findMachine(this, deviceId);
      if (row) row.direct_links_off = enabled ? undefined : true;
    }) as DevicesSliceActions["setDeviceDirectLinks"],

    setDeviceAppearance: action(function (
      this: DevicesDraft,
      deviceId: string,
      change: { display_name?: string; icon?: string; icon_color?: string },
      _ownerUserId?: string,
    ) {
      const boxesKey = settingsDataKey(
        "agentBoxes",
        (this.currentUser as any)?._id,
      );
      const boxes = boxesKey
        ? (this.settingsData as any)[boxesKey]?.value
        : undefined;
      const rows = [
        findMachine(this, deviceId),
        Array.isArray(boxes)
          ? boxes.find((b: any) => b.device_id === deviceId)
          : undefined,
      ];
      for (const row of rows as any[]) {
        if (!row) continue;
        if (change.display_name !== undefined)
          row.display_name =
            change.display_name.replace(/\s+/g, " ").trim() || null;
        const icon =
          change.icon !== undefined
            ? change.icon.trim().toLowerCase() || null
            : (row.icon ?? null);
        if (change.icon !== undefined) row.icon = icon;
        if (!icon) row.icon_color = null;
        else if (change.icon_color !== undefined)
          row.icon_color = change.icon_color.trim().toLowerCase() || null;
      }
    }) as DevicesSliceActions["setDeviceAppearance"],

    setAccountDevices: action(function (
      this: DevicesDraft,
      email: string,
      deviceIds: string[] | null,
    ) {
      const pool = this.accountPool as Record<string, any>;
      const key = email.toLowerCase();
      const row = Object.values(pool).find(
        (r) => r.mine && r.email === key && !r.team_id,
      );
      if (row)
        row.device_ids = deviceIds ? [...new Set(deviceIds)].sort() : null;
    }) as DevicesSliceActions["setAccountDevices"],

    setAccountShares: action(function (
      this: DevicesDraft,
      deviceId: string,
      email: string,
      teamIds: string[],
    ) {
      const pool = this.accountPool as Record<string, any>;
      const key = email.toLowerCase();
      const wanted = new Set(teamIds);
      const mine = Object.values(pool).filter(
        (r) => r.mine && r.email === key && r.team_id,
      );
      for (const r of mine)
        if (!wanted.has(String(r.team_id))) delete pool[r._id];
      const have = new Set(mine.map((r) => String(r.team_id)));
      for (const teamId of wanted) {
        if (have.has(teamId)) continue;
        const stub = `temp_pool_${key}_${teamId}`;
        pool[stub] = {
          _id: stub,
          share_key: `${key}|${teamId}`,
          team_id: teamId,
          user_id: this.currentUser?._id,
          contributor_name: this.currentUser?.name ?? "You",
          mine: true,
          email: key,
          holder_device_id: deviceId,
          profile_name: null,
          tier: null,
          subscription: null,
          usage: null,
          machines: 0,
          shared_at: Date.now(),
          split: [],
        };
      }
    }) as DevicesSliceActions["setAccountShares"],

    setDeviceSnippet: asyncAction(function (
      this: DevicesDraft,
      deviceId: string,
      change: DeviceSnippetChange,
    ) {
      const row = findMachine(this, deviceId);
      if (row) row.settings = settingsAfterSnippet(row.settings, change);
    }) as unknown as DevicesSliceActions["setDeviceSnippet"],

    requestDeviceUpdate: asyncAction(function (
      this: DevicesDraft,
      deviceId: string,
    ) {
      const row = findMachine(this, deviceId);
      if (row)
        Object.assign(row, {
          update_state: "requested",
          update_requested_at: Date.now(),
          update_error: undefined,
        });
    }) as unknown as DevicesSliceActions["requestDeviceUpdate"],

    setProviderKey: asyncAction(function (
      this: DevicesDraft,
      deviceId: string,
      change: ProviderKeyCommand,
    ) {
      const row = findMachine(this, deviceId);
      if (row)
        row.managed_provider_ids = managedIdsAfter(
          row.managed_provider_ids,
          change,
        );
    }) as unknown as DevicesSliceActions["setProviderKey"],

    revokeEnrollmentToken: action(function (
      this: DevicesDraft,
      teamId: string,
      tokenId: string,
    ) {
      const key = settingsDataKey(
        "managedDevices",
        (this.currentUser as any)?._id,
        teamId,
      );
      const token = key
        ? (this.settingsData as any)[key]?.value?.tokens?.find(
            (t: any) => String(t._id) === tokenId,
          )
        : undefined;
      if (token && !token.revoked_at) token.revoked_at = Date.now();
    }) as DevicesSliceActions["revokeEnrollmentToken"],

    revokeDeviceEnrollment: action(function (
      this: DevicesDraft,
      teamId: string,
      enrollmentId: string,
    ) {
      setManagedDeviceStatus(this, teamId, enrollmentId, "revoked");
    }) as DevicesSliceActions["revokeDeviceEnrollment"],

    restoreDeviceEnrollment: action(function (
      this: DevicesDraft,
      teamId: string,
      enrollmentId: string,
    ) {
      setManagedDeviceStatus(this, teamId, enrollmentId, "pending");
    }) as DevicesSliceActions["restoreDeviceEnrollment"],

    startResourceOffload: asyncAction(function (
      this: DevicesDraft,
      args: ResourceOffloadIntent,
    ) {
      const ids = [
        ...new Set(args.selections.map((s) => s.destination_id)),
      ].map((destination_id) => ({
        destination_id,
        batch_id: `mg-${crypto.randomUUID().replaceAll("-", "")}`,
      }));
      this.migrationBatches = [
        ...resourceOffloadStubs(args, ids, Date.now(), this.sessions),
        ...(this.migrationBatches ?? []),
      ];
      return { batch_ids: ids };
    }) as unknown as DevicesSliceActions["startResourceOffload"],

    requestMoveRehearsals: asyncAction(function (
      this: DevicesDraft,
      args: {
        request_id: string;
        source_device_id: string;
        selections: Array<{
          conversation_id: string;
          session_id: string;
          destination_id: string;
        }>;
      },
    ) {
      const at = Date.now();
      const stubs = args.selections.map((s, i) => ({
        _id: `${args.request_id}:${i}`,
        request_id: args.request_id,
        session_id: s.session_id,
        destination_id: s.destination_id,
        status: "pending" as const,
        result: null,
        error: null,
        created_at: at,
      }));
      this.moveRehearsals = [...(this.moveRehearsals ?? []), ...stubs];
    }) as unknown as DevicesSliceActions["requestMoveRehearsals"],

    cancelResourceOffload: asyncAction(function (
      this: DevicesDraft,
      batchId: string,
    ) {
      const requested_at = Date.now();
      const batch = this.migrationBatches?.find((b) => b.batch_id === batchId);
      if (batch) cancelResourceBatch(batch, requested_at);
      return { requested_at };
    }) as unknown as DevicesSliceActions["cancelResourceOffload"],

    retryMigrationBatch: asyncAction(function (
      this: DevicesDraft,
      batchId: string,
    ) {
      const batch = this.migrationBatches?.find((b) => b.batch_id === batchId);
      if (batch) requeueMigrationBatch(batch, Date.now());
    }) as unknown as DevicesSliceActions["retryMigrationBatch"],

    setSessionBackground: asyncAction(function (
      this: DevicesDraft,
      deviceId: string,
      sessionId: string,
      background: boolean,
    ) {
      const row = Object.values(this.machineResources ?? {}).find(
        (r: any) => r.device_id === deviceId,
      ) as any;
      if (!row) return;
      const rest = (row.background_sessions ?? []).filter(
        (id: string) => id !== sessionId,
      );
      row.background_sessions = background ? [...rest, sessionId] : rest;
    }) as unknown as DevicesSliceActions["setSessionBackground"],

    moveSessionToDevice: asyncAction(function (
      this: DevicesDraft,
      requestId: string,
      convId: string,
      toDeviceId: string,
      toRemote: boolean,
      toLabel?: string,
    ) {
      stampSessionCommand(this, {
        _id: requestId,
        conversation_id: convId,
        command: toRemote ? "move_to_device" : "resume_session",
        kind: "move",
        to_device_id: toDeviceId,
        to_remote: toRemote,
        to_label: toLabel ?? toDeviceId,
      });
    }) as unknown as DevicesSliceActions["moveSessionToDevice"],

    requestAdopt: asyncAction(function (
      _args: AdoptArgs,
    ) {}) as unknown as DevicesSliceActions["requestAdopt"],
    dismissAdoptFailure: asyncAction(function (
      _conversationId: string,
    ) {}) as unknown as DevicesSliceActions["dismissAdoptFailure"],

    forceSessionMove: asyncAction(function (
      this: DevicesDraft,
      requestId: string,
      conversationId: string,
      epoch: number,
      deviceId: string,
      label: string,
      _acknowledged: true,
      _retryFailedMove?: { move_id: string; revision: number },
    ) {
      stampSessionCommand(this, {
        _id: requestId,
        conversation_id: conversationId,
        kind: "force-move",
        command: "force_move",
        to_device_id: deviceId,
        to_label: label,
        source_epoch: epoch,
      });
    }) as unknown as DevicesSliceActions["forceSessionMove"],

    cancelSessionMove: asyncAction(function (
      this: DevicesDraft,
      requestId: string,
      conversationId: string,
      moveId: string,
    ) {
      stampSessionCommand(this, {
        _id: requestId,
        conversation_id: conversationId,
        kind: "careful-move",
        command: "cancel_move",
        op: "cancel",
        move_id: moveId,
      });
    }) as unknown as DevicesSliceActions["cancelSessionMove"],

    chooseSessionMoveDestination: asyncAction(function (
      this: DevicesDraft,
      requestId: string,
      conversationId: string,
      _epoch: number,
      deviceId: string,
      failedMove: { move_id: string; revision: number },
    ) {
      stampSessionCommand(this, {
        _id: requestId,
        conversation_id: conversationId,
        kind: "careful-move",
        command: "choose_move_destination",
        op: "retry",
        move_id: failedMove.move_id,
        revision: failedMove.revision,
        to_device_id: deviceId,
      });
    }) as unknown as DevicesSliceActions["chooseSessionMoveDestination"],

    requestAccountSwitch: asyncAction(function (
      this: DevicesDraft,
      requestId: string,
      args: AccountSwitchArgs,
      intent?: { profile?: string; email?: string },
    ) {
      stampSessionCommand(this, {
        _id: requestId,
        command: "switch_account",
        kind: "switch",
        device_id: args.device_id ?? null,
        conversation_id:
          args.conversation_ids?.length === 1 ? args.conversation_ids[0] : null,
        profile: intent?.profile ?? args.profile,
        email: intent?.email ?? args.email,
      });
    }) as unknown as DevicesSliceActions["requestAccountSwitch"],

    cancelPeerTransfer: action(function (
      this: DevicesDraft,
      id: string,
      startedAt: number,
    ) {
      this.peerTransferCancels[id] = startedAt;
    }) as DevicesSliceActions["cancelPeerTransfer"],

    dismissPeerTransfer: action(function (
      this: DevicesDraft,
      id: string,
      startedAt: number,
    ) {
      const conv = this.conversations[id] as any;
      if (conv?.peer_transfer?.started_at === startedAt)
        conv.peer_transfer = null;
    }) as DevicesSliceActions["dismissPeerTransfer"],
  };
}

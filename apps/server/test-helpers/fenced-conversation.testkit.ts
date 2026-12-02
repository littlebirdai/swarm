import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import { isHostedAgentType } from "@codecast/agent-clients/agentClients";
import {
  OWNED_RUNTIMES,
  type OwnedAgent,
} from "@codecast/agent-clients/executionBinding";
import type { Id } from "../convex/_generated/dataModel";
import { EXECUTION_PROTOCOL_CAPABILITIES } from "../convex/lib/execution-binding.validators";

type FencedDb = {
  get(id: any): Promise<any>;
  insert(table: any, row: any): Promise<any>;
  patch(id: any, fields: any): Promise<void>;
};

export type FencedFixtureOptions = {
  agent?: OwnedAgent;
  ownerDeviceId?: string;
  daemonBootId?: string;
  projectPath?: string;
  baton?: boolean;
  now?: number;
};

function agentOf(agentType: string | undefined): OwnedAgent {
  if (agentType === "claude_code" || agentType === "claude") return "claude";
  if (agentType === "grok" || agentType === "antigravity") return agentType;
  return "codex";
}

function fencedRows(
  conversation: {
    _id: any;
    user_id: any;
    agent_type?: string;
    owner_device_id?: string;
    project_path?: string;
  },
  options: FencedFixtureOptions,
) {
  const agent = options.agent ?? agentOf(conversation.agent_type);
  const now = options.now ?? Date.now();
  const ownerDeviceId =
    options.ownerDeviceId ?? conversation.owner_device_id ?? "fenced-device";
  const capabilities = [
    ...EXECUTION_PROTOCOL_CAPABILITIES,
    ...(options.baton ? [STEER_BATON_CAPABILITY] : []),
  ];
  return {
    ownerDeviceId,
    head: {
      conversation_id: conversation._id,
      owner_user_id: conversation.user_id,
      protocol_state: "fenced" as const,
      protocol_version: 1,
      current_epoch: 1,
      admission_epoch: 1,
      next_conversation_sequence: 1,
      next_nonterminal_sequence: 1,
      created_at: now,
      updated_at: now,
    },
    binding: {
      conversation_id: conversation._id,
      epoch: 1,
      owner_user_id: conversation.user_id,
      owner_device_id: ownerDeviceId,
      daemon_boot_id: options.daemonBootId ?? "fenced-boot",
      requested_agent: agent,
      transport: OWNED_RUNTIMES[agent].transport,
      project_path:
        options.projectPath ?? conversation.project_path ?? "/fixture/project",
      configuration_revision: 1,
      protocol_version: 1,
      required_capabilities: capabilities,
      capabilities,
      operation_id: `fenced-operation-${conversation._id}`,
      handle: `${OWNED_RUNTIMES[agent].checkpointPrefix}fixture`,
      state: "ready" as const,
      actual_agent: agent,
      runtime_id: `fenced-runtime-${conversation._id}`,
      applied_configuration_revision: 1,
      created_at: now,
      updated_at: now,
    },
  };
}

export async function fenceOwnedConversation(
  db: FencedDb,
  conversationId: Id<"conversations">,
  options: FencedFixtureOptions = {},
) {
  const conversation = await db.get(conversationId);
  if (!conversation) throw new Error("fenceOwnedConversation: no conversation");
  const rows = fencedRows(conversation, options);
  const head = await db.insert("conversation_execution_heads", rows.head);
  const binding = await db.insert("execution_bindings", rows.binding);
  await db.patch(conversationId, {
    execution_protocol_state: "fenced",
    execution_protocol_version: 1,
    owner_device_id: rows.ownerDeviceId,
  });
  return { head, binding, ownerDeviceId: rows.ownerDeviceId };
}

function needsFence(conversation: any) {
  return (
    conversation.execution_protocol_state === undefined &&
    conversation.watch_adopt === undefined &&
    conversation.cloud_placement !== "pending" &&
    !isHostedAgentType(conversation.agent_type)
  );
}

export function fencedSeed<Tables extends Record<string, any[]>>(
  tables: Tables,
  options: FencedFixtureOptions = {},
): Tables & {
  conversation_execution_heads: any[];
  execution_bindings: any[];
} {
  const seeded = tables as Tables & {
    conversation_execution_heads: any[];
    execution_bindings: any[];
  };
  seeded.conversation_execution_heads ??= [];
  seeded.execution_bindings ??= [];
  for (const conversation of tables.conversations ?? []) {
    const seededByUs =
      conversation.execution_protocol_state === "fenced" &&
      conversation.execution_protocol_version === 1 &&
      !seeded.conversation_execution_heads.some(
        (head) => head.conversation_id === conversation._id,
      );
    if (!needsFence(conversation) && !seededByUs) continue;
    const rows = fencedRows(conversation, options);
    seeded.conversation_execution_heads.push({
      _id: `heads_${conversation._id}`,
      ...rows.head,
    });
    seeded.execution_bindings.push({
      _id: `bindings_${conversation._id}`,
      ...rows.binding,
    });
    Object.assign(conversation, {
      execution_protocol_state: "fenced",
      execution_protocol_version: 1,
      owner_device_id: rows.ownerDeviceId,
    });
  }
  return seeded;
}

export function pushFenced(
  tables: Record<string, any[]>,
  ...conversations: any[]
) {
  (tables.conversations ??= []).push(...conversations);
  fencedSeed({
    conversations,
    conversation_execution_heads: (tables.conversation_execution_heads ??= []),
    execution_bindings: (tables.execution_bindings ??= []),
  });
}

export async function insertOwnedConversation(
  db: FencedDb,
  row: Record<string, unknown>,
  options: FencedFixtureOptions = {},
): Promise<Id<"conversations">> {
  const id = await db.insert("conversations", row);
  await fenceOwnedConversation(db, id, options);
  return id;
}

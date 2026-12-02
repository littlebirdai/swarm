import {
  fenceOwnedConversation,
  type FencedFixtureOptions,
} from "./fenced-conversation.testkit";
import { nestingKeysFor } from "../convex/lib/nesting-keys.state";
import { insertDevice } from "./device.testkit";
import { testFaker } from "@codecast/test-helpers/faker";
import type { Doc, Id, TableNames } from "../convex/_generated/dataModel";
import type { DatabaseWriter } from "../convex/_generated/server";
import { hashToken } from "../convex/apiTokens";
import { claimFixtureSeed } from "./database.testkit";

export type NewRow<Table extends TableNames> = Omit<
  Doc<Table>,
  "_id" | "_creationTime"
>;

export function fixtureRows(db: DatabaseWriter, seed: string) {
  claimFixtureSeed(seed);
  const faker = testFaker(seed);
  const date = 1_735_689_600_000;
  const timestamps = { created_at: date, updated_at: date };
  const shortId = (prefix: string) =>
    `${prefix}-${faker.number.int({ min: 1, max: 999_999_999 })}`;

  return {
    user(fields: NewRow<"users"> = {}) {
      return db.insert("users", fields);
    },
    team(fields: Partial<NewRow<"teams">> = {}) {
      return db.insert("teams", {
        name: faker.company.name(),
        invite_code: faker.string.alphanumeric(12),
        created_at: date,
        ...fields,
      });
    },
    membership(
      user: Id<"users">,
      team: Id<"teams">,
      fields: Partial<NewRow<"team_memberships">> = {},
    ) {
      return db.insert("team_memberships", {
        user_id: user,
        team_id: team,
        role: "member",
        joined_at: date,
        ...fields,
      });
    },
    async conversation(
      user: Id<"users">,
      fields: Partial<NewRow<"conversations">> = {},
    ) {
      const row: NewRow<"conversations"> = {
        user_id: user,
        session_id: faker.string.uuid(),
        agent_type: "claude_code",
        started_at: date,
        updated_at: date,
        message_count: 0,
        is_private: true,
        status: "active",
        ...(fields.share_token ? { share_token_at: Date.now() } : {}),
        ...fields,
      };
      return db.insert("conversations", {
        ...row,
        ...(await nestingKeysFor(db, row)),
      });
    },
    async ownedDevice(
      user: Id<"users">,
      fields: Partial<NewRow<"devices">> & { device_id: string },
      agents: readonly ("claude" | "codex")[] = ["claude", "codex"],
    ) {
      const device = await this.device(user, {
        last_seen: Date.now(),
        local_project_roots: ["/fixture/project"],
        ...fields,
      });
      await db.insert("execution_daemon_boots", {
        user_id: user,
        owner_device_id: fields.device_id,
        daemon_boot_id: `${fields.device_id}-boot`,
        boot_number: 1,
        registration_seq: 1,
        registered_at: date,
        reconciled_at: date,
        agent_statuses: agents.map((agent) => ({
          agent,
          status: "owned" as const,
        })),
      });
      return device;
    },
    async ownedConversation(
      user: Id<"users">,
      fields: Partial<NewRow<"conversations">> = {},
      options: FencedFixtureOptions = {},
    ) {
      const conversation = await this.conversation(user, fields);
      await fenceOwnedConversation(db, conversation, options);
      return conversation;
    },
    message(
      conversation: Id<"conversations">,
      fields: Partial<NewRow<"messages">> = {},
    ) {
      return db.insert("messages", {
        conversation_id: conversation,
        message_uuid: faker.string.uuid(),
        role: "user",
        content: faker.lorem.sentence(),
        timestamp: date,
        ...fields,
      });
    },
    task(user: Id<"users">, fields: Partial<NewRow<"tasks">> = {}) {
      return db.insert("tasks", {
        user_id: user,
        short_id: shortId("ct"),
        title: faker.lorem.sentence(),
        task_type: "task",
        status: "open",
        priority: "medium",
        source: "human",
        ...timestamps,
        ...fields,
      });
    },
    plan(user: Id<"users">, fields: Partial<NewRow<"plans">> = {}) {
      return db.insert("plans", {
        user_id: user,
        short_id: shortId("pl"),
        title: faker.lorem.sentence(),
        status: "active",
        source: "human",
        ...timestamps,
        ...fields,
      });
    },
    project(user: Id<"users">, fields: Partial<NewRow<"projects">> = {}) {
      return db.insert("projects", {
        user_id: user,
        short_id: shortId("pr"),
        title: faker.lorem.sentence(),
        status: "active",
        workspace: `user:${user}`,
        ...timestamps,
        ...fields,
      });
    },
    templateInstance(
      user: Id<"users">,
      project: Id<"projects">,
      fields: Partial<NewRow<"org_template_instances">> = {},
    ) {
      return db.insert("org_template_instances", {
        instance_key: faker.string.uuid(),
        instance: "acme-growth",
        workspace: `user:${user}`,
        template_id: "growth",
        version: "2.0.0",
        digest: faker.string.hexadecimal({ length: 64, prefix: "" }),
        project_id: project,
        phase: "ready",
        update_policy: "stable",
        created_by: user,
        ...timestamps,
        ...fields,
      });
    },
    doc(user: Id<"users">, fields: Partial<NewRow<"docs">> = {}) {
      return db.insert("docs", {
        user_id: user,
        title: faker.lorem.sentence(),
        content: faker.lorem.paragraph(),
        doc_type: "note",
        source: "human",
        ...timestamps,
        ...fields,
      });
    },
    device(user: Id<"users">, fields: Partial<NewRow<"devices">> = {}) {
      return insertDevice(db, {
        user_id: user,
        device_id: faker.string.uuid(),
        label: faker.word.noun(),
        platform: "darwin",
        last_seen: date,
        ...fields,
      });
    },
    session(
      user: Id<"users">,
      fields: Partial<NewRow<"managed_sessions">> = {},
    ) {
      return db.insert("managed_sessions", {
        user_id: user,
        session_id: faker.string.uuid(),
        pid: faker.number.int({ min: 100, max: 99999 }),
        started_at: date,
        last_heartbeat: date,
        ...fields,
      });
    },
    role(user: Id<"users">, fields: Partial<NewRow<"org_roles">> = {}) {
      return db.insert("org_roles", {
        short_id: shortId("or"),
        scope_type: "user",
        host_user_id: user,
        name: faker.person.jobTitle(),
        handle: faker.string.alpha({ length: 12, casing: "lower" }),
        scope: { project_ids: [], plan_ids: [] },
        reports_to: { kind: "user", user_id: user },
        status: "active",
        created_by: user,
        ...timestamps,
        ...fields,
      });
    },
    artifact(
      user: Id<"users">,
      storage: Id<"_storage">,
      fields: Partial<NewRow<"artifacts">> = {},
    ) {
      return db.insert("artifacts", {
        user_id: user,
        storage_id: storage,
        slug: faker.string.alphanumeric(12),
        title: faker.lorem.sentence(),
        version: 1,
        size: 1,
        ...timestamps,
        ...fields,
      });
    },
    async token(user: Id<"users">, token: string) {
      return db.insert("api_tokens", {
        user_id: user,
        token_hash: await hashToken(token),
        name: faker.word.noun(),
        created_at: date,
        last_used_at: date,
      });
    },
  };
}

import { indexTerms } from "@hyperbot/memory-sqlite";
import { DatabaseSync, type DatabaseSyncOptions } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { EventUpdates, type EventTopic, type EventTransport } from "@hyperbot/events";

type SqlValue = string | number | null;

export class Sqlite extends DatabaseSync {
  readonly eventUpdates: EventUpdates;
  private pendingEvents?: Set<EventTopic>;
  private committedActions?: (() => void)[];

  constructor(path: ConstructorParameters<typeof DatabaseSync>[0], options: DatabaseSyncOptions = {}, transport?: EventTransport) {
    super(path, options);
    this.function("memory_terms", { deterministic: true }, value => indexTerms(String(value)).join(" "));
    this.eventUpdates = new EventUpdates(transport);
  }

  eventChanged(topic: EventTopic): void {
    if (this.pendingEvents) this.pendingEvents.add(topic);
    else this.eventUpdates.notify(topic);
  }

  afterCommit(action: () => void): void {
    if (this.committedActions) this.committedActions.push(action);
    else action();
  }

  get<T>(sql: string, ...values: SqlValue[]): T | undefined {
    return this.prepare(sql).get(...values) as T | undefined;
  }

  all<T>(sql: string, ...values: SqlValue[]): T[] {
    return this.prepare(sql).all(...values) as T[];
  }

  transaction<T>(action: () => T): T {
    this.exec("BEGIN IMMEDIATE");
    const pending = new Set<EventTopic>();
    const actions: (() => void)[] = [];
    this.pendingEvents = pending;
    this.committedActions = actions;
    let result: T;
    try {
      result = action();
      this.exec("COMMIT");
    } catch (error) {
      this.exec("ROLLBACK");
      throw error;
    } finally {
      this.pendingEvents = undefined;
      this.committedActions = undefined;
    }
    for (const action of actions) action();
    for (const topic of pending) this.eventUpdates.notify(topic);
    return result;
  }
}

export function migrateV1(db: Sqlite): void {
  db.exec(`
    BEGIN;
    CREATE TABLE bots (
      id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, instructions TEXT NOT NULL
    ) STRICT;
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY NOT NULL, bot_id TEXT NOT NULL REFERENCES bots(id)
    ) STRICT;
    CREATE TABLE memories (
      id TEXT PRIMARY KEY NOT NULL, bot_id TEXT NOT NULL REFERENCES bots(id), text TEXT NOT NULL
    ) STRICT;
    CREATE INDEX memories_by_bot ON memories(bot_id);
    CREATE TABLE runs (
      id TEXT PRIMARY KEY NOT NULL, bot_id TEXT NOT NULL REFERENCES bots(id),
      conversation_id TEXT REFERENCES conversations(id), input TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'succeeded', 'failed', 'interrupted')),
      output TEXT, error TEXT, request_key TEXT NOT NULL UNIQUE
    ) STRICT;
    CREATE INDEX runs_by_state ON runs(state);
    CREATE INDEX runs_by_conversation ON runs(conversation_id);
    CREATE TABLE events (
      id INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id),
      state TEXT NOT NULL, at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX events_by_run ON events(run_id, id);
    PRAGMA user_version = 1;
    COMMIT;
  `);
}

export function migrateGroups(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL) STRICT;
    INSERT INTO users VALUES ('local-owner', 'Local owner');
    CREATE TABLE applications (
      id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, scopes TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1))
    ) STRICT;
    CREATE TABLE app_credentials (
      token_hash TEXT PRIMARY KEY NOT NULL, application_id TEXT NOT NULL REFERENCES applications(id),
      user_id TEXT NOT NULL REFERENCES users(id)
    ) STRICT;
    CREATE TABLE groups (
      id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, owner_id TEXT NOT NULL REFERENCES users(id)
    ) STRICT;
    CREATE TABLE group_members (
      group_id TEXT NOT NULL REFERENCES groups(id), kind TEXT NOT NULL CHECK (kind IN ('user', 'bot')),
      member_id TEXT NOT NULL, PRIMARY KEY (group_id, kind, member_id)
    ) STRICT;
    CREATE INDEX group_members_by_identity ON group_members(kind, member_id);
    CREATE TABLE group_messages (
      id TEXT PRIMARY KEY NOT NULL, group_id TEXT NOT NULL REFERENCES groups(id),
      author_kind TEXT NOT NULL CHECK (author_kind IN ('user', 'bot')), author_id TEXT NOT NULL,
      author_name TEXT NOT NULL, text TEXT NOT NULL, mentions TEXT NOT NULL, at TEXT NOT NULL,
      request_key TEXT, run_id TEXT UNIQUE REFERENCES runs(id),
      UNIQUE (group_id, author_id, request_key)
    ) STRICT;
    CREATE INDEX group_messages_by_group ON group_messages(group_id);
    CREATE TABLE group_events (
      id INTEGER PRIMARY KEY, group_id TEXT NOT NULL REFERENCES groups(id), at TEXT NOT NULL, data TEXT NOT NULL
    ) STRICT;
    CREATE INDEX group_events_by_group ON group_events(group_id, id);
    ALTER TABLE bots ADD COLUMN owner_id TEXT NOT NULL DEFAULT 'local-owner';
    ALTER TABLE conversations ADD COLUMN owner_id TEXT NOT NULL DEFAULT 'local-owner';
    ALTER TABLE runs ADD COLUMN owner_id TEXT NOT NULL DEFAULT 'local-owner';
    ALTER TABLE runs ADD COLUMN application_id TEXT REFERENCES applications(id);
    ALTER TABLE runs ADD COLUMN group_id TEXT REFERENCES groups(id);
    ALTER TABLE runs ADD COLUMN origin_message_id TEXT REFERENCES group_messages(id);
    ALTER TABLE runs ADD COLUMN parent_run_id TEXT REFERENCES runs(id);
    ALTER TABLE runs ADD COLUMN handoff_bot_id TEXT REFERENCES bots(id);
    ALTER TABLE runs ADD COLUMN handoff_text TEXT;
    CREATE INDEX runs_by_group ON runs(group_id);
    CREATE INDEX runs_by_origin_message ON runs(origin_message_id);
    CREATE UNIQUE INDEX runs_by_parent ON runs(parent_run_id) WHERE parent_run_id IS NOT NULL;
    PRAGMA user_version = 2;
  `));
}

export function migrateWebhooks(db: Sqlite): void {
  db.transaction(() => db.exec(`
    ALTER TABLE group_messages ADD COLUMN source TEXT NOT NULL DEFAULT 'chat';
    CREATE TABLE webhooks (
      id TEXT PRIMARY KEY NOT NULL, owner_id TEXT NOT NULL REFERENCES users(id),
      application_id TEXT REFERENCES applications(id), name TEXT NOT NULL, bot_id TEXT NOT NULL REFERENCES bots(id),
      group_id TEXT REFERENCES groups(id), handoff_bot_id TEXT REFERENCES bots(id), instruction TEXT NOT NULL,
      payload_fields TEXT NOT NULL, secret TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1))
    ) STRICT;
    CREATE INDEX webhooks_by_owner ON webhooks(owner_id);
    CREATE TABLE webhook_deliveries (
      webhook_id TEXT NOT NULL REFERENCES webhooks(id), external_id TEXT NOT NULL, payload_hash TEXT NOT NULL,
      run_id TEXT NOT NULL UNIQUE REFERENCES runs(id), at TEXT NOT NULL,
      PRIMARY KEY (webhook_id, external_id)
    ) STRICT;
    PRAGMA user_version = 3;
  `));
}

export function migrateSchedules(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE schedules (
      id TEXT PRIMARY KEY NOT NULL, owner_id TEXT NOT NULL REFERENCES users(id), application_id TEXT REFERENCES applications(id),
      name TEXT NOT NULL, bot_id TEXT NOT NULL REFERENCES bots(id), group_id TEXT REFERENCES groups(id),
      handoff_bot_id TEXT REFERENCES bots(id), instruction TEXT NOT NULL, start_at_local TEXT NOT NULL, time_zone TEXT NOT NULL,
      cadence TEXT NOT NULL CHECK (cadence IN ('once', 'daily', 'weekly', 'weekdays')),
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)), next_due INTEGER
    ) STRICT;
    CREATE INDEX schedules_by_owner ON schedules(owner_id);
    CREATE INDEX schedules_due ON schedules(enabled, next_due);
    CREATE TABLE schedule_occurrences (
      id TEXT PRIMARY KEY NOT NULL, schedule_id TEXT NOT NULL REFERENCES schedules(id), occurrence_key TEXT NOT NULL,
      scheduled_at TEXT NOT NULL, mode TEXT NOT NULL CHECK (mode IN ('automatic', 'manual')),
      status TEXT NOT NULL CHECK (status IN ('enqueued', 'missed', 'busy', 'authorization_revoked')),
      run_id TEXT UNIQUE REFERENCES runs(id), UNIQUE (schedule_id, occurrence_key)
    ) STRICT;
    PRAGMA user_version = 4;
  `));
}

export function migrateTools(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE bot_tools (
      bot_id TEXT NOT NULL REFERENCES bots(id), name TEXT NOT NULL, PRIMARY KEY (bot_id, name)
    ) STRICT;
    CREATE TABLE tool_pauses (
      run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id), continuation TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE tool_calls (
      id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id), continuation TEXT NOT NULL,
      interrupt_id TEXT NOT NULL, model_call_id TEXT NOT NULL, name TEXT NOT NULL, version TEXT NOT NULL,
      parameters TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('ready', 'pending', 'executing', 'complete', 'denied', 'failed', 'unknown')),
      content TEXT, UNIQUE (run_id, interrupt_id), UNIQUE (run_id, model_call_id)
    ) STRICT;
    CREATE INDEX tool_calls_by_pause ON tool_calls(run_id, continuation, status);
    CREATE TABLE action_requests (
      id TEXT PRIMARY KEY NOT NULL REFERENCES tool_calls(id), kind TEXT NOT NULL CHECK (kind IN ('approval', 'clarification')),
      status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'answered', 'expired')),
      expires_at INTEGER NOT NULL, resolution TEXT
    ) STRICT;
    CREATE INDEX action_requests_by_status ON action_requests(status, expires_at);
    CREATE TABLE artifacts (
      id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id), name TEXT NOT NULL,
      media_type TEXT NOT NULL CHECK (media_type IN ('text/plain', 'text/markdown')), size INTEGER NOT NULL,
      created_at TEXT NOT NULL, published INTEGER NOT NULL CHECK (published IN (0, 1)) DEFAULT 0
    ) STRICT;
    CREATE INDEX artifacts_by_run ON artifacts(run_id);
    ALTER TABLE events ADD COLUMN kind TEXT NOT NULL DEFAULT 'run.state_changed';
    ALTER TABLE events ADD COLUMN reference_id TEXT;
    PRAGMA user_version = 5;
  `));
}

export function migrateConnections(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE connector_links (
      id TEXT PRIMARY KEY NOT NULL, state_hash TEXT NOT NULL UNIQUE, owner_id TEXT NOT NULL REFERENCES users(id),
      application_id TEXT REFERENCES applications(id), toolkit TEXT NOT NULL, auth_config_id TEXT NOT NULL,
      remote_account_id TEXT NOT NULL, expires_at INTEGER NOT NULL, completed_at TEXT
    ) STRICT;
    CREATE TABLE connector_accounts (
      id TEXT PRIMARY KEY NOT NULL, owner_id TEXT NOT NULL REFERENCES users(id), toolkit TEXT NOT NULL,
      auth_config_id TEXT NOT NULL, remote_account_id TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL CHECK (status IN ('active', 'revoked')), connected_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX connector_accounts_by_owner ON connector_accounts(owner_id);
    CREATE TABLE connector_grants (
      id TEXT PRIMARY KEY NOT NULL, connection_id TEXT NOT NULL REFERENCES connector_accounts(id),
      bot_id TEXT NOT NULL REFERENCES bots(id), group_id TEXT REFERENCES groups(id), tool_slug TEXT NOT NULL,
      definition TEXT NOT NULL, fixed_arguments TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1))
    ) STRICT;
    CREATE UNIQUE INDEX connector_grant_scope ON connector_grants(bot_id, COALESCE(group_id, ''), tool_slug) WHERE enabled = 1;
    ALTER TABLE tool_calls ADD COLUMN binding TEXT;
    PRAGMA user_version = 6;
  `));
}

export function migrateConnectorTriggers(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE connector_triggers (
      id TEXT PRIMARY KEY NOT NULL, remote_id TEXT NOT NULL UNIQUE, connection_id TEXT NOT NULL REFERENCES connector_accounts(id),
      owner_id TEXT NOT NULL REFERENCES users(id), application_id TEXT REFERENCES applications(id), trigger_slug TEXT NOT NULL,
      name TEXT NOT NULL, bot_id TEXT NOT NULL REFERENCES bots(id), group_id TEXT REFERENCES groups(id),
      handoff_bot_id TEXT REFERENCES bots(id), instruction TEXT NOT NULL, payload_fields TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1))
    ) STRICT;
    CREATE INDEX connector_triggers_by_owner ON connector_triggers(owner_id);
    CREATE TABLE connector_trigger_deliveries (
      trigger_id TEXT NOT NULL REFERENCES connector_triggers(id), event_id TEXT NOT NULL, payload_hash TEXT NOT NULL,
      run_id TEXT NOT NULL UNIQUE REFERENCES runs(id), accepted_at TEXT NOT NULL,
      PRIMARY KEY (trigger_id, event_id)
    ) STRICT;
    ALTER TABLE runs ADD COLUMN origin_connection_id TEXT REFERENCES connector_accounts(id);
    PRAGMA user_version = 7;
  `));
}

export function migrateComputers(db: Sqlite): void {
  db.transaction(() => {
    db.exec(`
      CREATE TABLE bot_computers (
        id TEXT PRIMARY KEY NOT NULL, bot_id TEXT NOT NULL UNIQUE REFERENCES bots(id)
      ) STRICT;
      PRAGMA user_version = 8;
    `);
    const assign = db.prepare("INSERT INTO bot_computers VALUES (?, ?)");
    for (const { id } of db.all<{ id: string }>("SELECT id FROM bots")) assign.run(randomUUID(), id);
  });
}

export function migrateExecutionLeases(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE run_leases (
      run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id),
      id TEXT NOT NULL UNIQUE, acquired_at TEXT NOT NULL
    ) STRICT;
    PRAGMA user_version = 9;
  `));
}

export function migrateWorkerBinding(db: Sqlite): void {
  db.transaction(() => db.exec(`
    ALTER TABLE tool_pauses ADD COLUMN worker_id TEXT;
    ALTER TABLE run_leases ADD COLUMN worker_id TEXT;
    PRAGMA user_version = 10;
  `));
}

export function migrateRunOutput(db: Sqlite): void {
  db.transaction(() => db.exec(`
    ALTER TABLE runs ADD COLUMN output_preview TEXT;
    ALTER TABLE runs ADD COLUMN output_revision INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE events ADD COLUMN payload TEXT;
    PRAGMA user_version = 11;
  `));
}

export function migrateMemorySettings(db: Sqlite): void {
  db.transaction(() => db.exec(`
    ALTER TABLE memories ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE memories ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'shared'));
    ALTER TABLE memories ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1));
    ALTER TABLE memories ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE memories ADD COLUMN deleted_at TEXT;
    ALTER TABLE runs ADD COLUMN memory_command INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE memory_revisions (
      memory_id TEXT NOT NULL REFERENCES memories(id), version INTEGER NOT NULL,
      operation TEXT NOT NULL CHECK (operation IN ('created', 'updated', 'deleted')), at TEXT, source TEXT NOT NULL,
      PRIMARY KEY (memory_id, version)
    ) STRICT;
    INSERT INTO memory_revisions (memory_id, version, operation, at, source)
      SELECT id, 1, 'created', NULL, '{"kind":"legacy","userId":null,"runId":null,"actionId":null}' FROM memories;
    CREATE INDEX active_memory_recall ON memories(bot_id, visibility, pinned) WHERE deleted_at IS NULL;
    PRAGMA user_version = 12;
  `));
}

export function migrateArtifactInputs(db: Sqlite): void {
  db.transaction(() => db.exec(`
    ALTER TABLE group_messages ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE runs ADD COLUMN handoff_instruction TEXT;
    ALTER TABLE runs ADD COLUMN execution_attempt INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE run_artifact_inputs (
      run_id TEXT NOT NULL REFERENCES runs(id), artifact_id TEXT NOT NULL REFERENCES artifacts(id),
      PRIMARY KEY (run_id, artifact_id)
    ) STRICT;
    CREATE TABLE handoff_retries (
      run_id TEXT NOT NULL REFERENCES runs(id), request_key TEXT NOT NULL,
      PRIMARY KEY (run_id, request_key)
    ) STRICT;
    PRAGMA user_version = 13;
  `));
}

export function migrateContextSnapshots(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE context_snapshots (
      execution_id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id),
      attempt INTEGER NOT NULL, created_at TEXT NOT NULL, snapshot TEXT NOT NULL
    ) STRICT;
    CREATE INDEX context_snapshots_by_run ON context_snapshots(run_id, attempt);
    PRAGMA user_version = 14;
  `));
}

export function migrateAgentState(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE agent_events (
      event_id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id), execution_id TEXT NOT NULL,
      local_seq INTEGER NOT NULL, type TEXT NOT NULL, proposal TEXT NOT NULL, UNIQUE (run_id, execution_id, local_seq)
    ) STRICT;
    CREATE TABLE agent_windows (
      run_id TEXT NOT NULL REFERENCES runs(id), attempt INTEGER NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
      expires_at INTEGER, PRIMARY KEY (run_id, attempt, key)
    ) STRICT;
    CREATE TABLE agent_model_calls (
      run_id TEXT NOT NULL REFERENCES runs(id), execution_id TEXT NOT NULL, call_id TEXT NOT NULL, usage TEXT,
      PRIMARY KEY (run_id, execution_id, call_id)
    ) STRICT;
    PRAGMA user_version = 15;
  `));
}

export function migrateAgentPauses(db: Sqlite): void {
  db.transaction(() => db.exec(`
    ALTER TABLE tool_pauses ADD COLUMN native_execution_id TEXT;
    CREATE TABLE agent_requests (
      run_id TEXT NOT NULL REFERENCES runs(id), attempt INTEGER NOT NULL, body TEXT NOT NULL,
      PRIMARY KEY (run_id, attempt)
    ) STRICT;
    PRAGMA user_version = 16;
  `));
}

export function migrateAgentGroupContext(db: Sqlite): void {
  db.transaction(() => db.exec(`
    ALTER TABLE agent_requests ADD COLUMN context_execution_id TEXT REFERENCES context_snapshots(execution_id);
    PRAGMA user_version = 17;
  `));
}

export function migrateScheduleCapabilityResult(db: Sqlite): void {
  db.transaction(() => db.exec(`
    ALTER TABLE schedule_occurrences RENAME TO old_schedule_occurrences;
    CREATE TABLE schedule_occurrences (
      id TEXT PRIMARY KEY NOT NULL, schedule_id TEXT NOT NULL REFERENCES schedules(id), occurrence_key TEXT NOT NULL,
      scheduled_at TEXT NOT NULL, mode TEXT NOT NULL CHECK (mode IN ('automatic', 'manual')),
      status TEXT NOT NULL CHECK (status IN ('enqueued', 'missed', 'busy', 'authorization_revoked', 'capability_unavailable')),
      run_id TEXT UNIQUE REFERENCES runs(id), UNIQUE (schedule_id, occurrence_key)
    ) STRICT;
    INSERT INTO schedule_occurrences SELECT * FROM old_schedule_occurrences ORDER BY rowid;
    DROP TABLE old_schedule_occurrences;
    PRAGMA user_version = 18;
  `));
}

export function migrateGroupResultDeliveries(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE group_result_deliveries (
      id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id),
      group_id TEXT NOT NULL REFERENCES groups(id), artifact_id TEXT UNIQUE REFERENCES artifacts(id),
      created_at TEXT NOT NULL, message_id TEXT UNIQUE REFERENCES group_messages(id), published_at TEXT,
      CHECK ((message_id IS NULL) = (published_at IS NULL))
    ) STRICT;
    CREATE UNIQUE INDEX group_result_message_per_run ON group_result_deliveries(run_id) WHERE artifact_id IS NULL;
    CREATE INDEX group_result_deliveries_by_run ON group_result_deliveries(run_id);
    CREATE TABLE group_result_attempts (
      delivery_id TEXT NOT NULL REFERENCES group_result_deliveries(id), attempt INTEGER NOT NULL,
      publisher_id TEXT NOT NULL, publisher_version TEXT NOT NULL, attempted_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('failed', 'published')),
      PRIMARY KEY (delivery_id, attempt)
    ) STRICT;
    INSERT INTO group_result_deliveries
    SELECT m.id, m.run_id, m.group_id, NULL, m.at, m.id, m.at FROM group_messages m
    JOIN runs r ON r.id = m.run_id AND r.group_id = m.group_id
    WHERE m.author_kind = 'bot' AND m.source = 'chat';
    INSERT INTO group_result_deliveries
    SELECT m.id, a.run_id, m.group_id, a.id, m.at, m.id, m.at FROM group_messages m
    JOIN artifacts a ON a.id = json_extract(m.attachments, '$[0].id')
    JOIN runs r ON r.id = a.run_id AND r.group_id = m.group_id
    WHERE m.source = 'artifact' AND a.published = 1;
    INSERT INTO group_result_attempts
    SELECT id, 1, 'native-group', '1', published_at, 'published' FROM group_result_deliveries;
    PRAGMA user_version = 19;
  `));
}

export function migrateAutomationConversations(db: Sqlite): void {
  db.transaction(() => db.exec(`
    ALTER TABLE schedules ADD COLUMN conversation_id TEXT REFERENCES conversations(id)
      CHECK (conversation_id IS NULL OR (group_id IS NULL AND handoff_bot_id IS NULL));
    ALTER TABLE webhooks ADD COLUMN conversation_id TEXT REFERENCES conversations(id)
      CHECK (conversation_id IS NULL OR (group_id IS NULL AND handoff_bot_id IS NULL));
    ALTER TABLE connector_triggers ADD COLUMN conversation_id TEXT REFERENCES conversations(id)
      CHECK (conversation_id IS NULL OR (group_id IS NULL AND handoff_bot_id IS NULL));
    ALTER TABLE runs ADD COLUMN trigger_source TEXT CHECK (trigger_source IN ('schedule', 'webhook', 'composio'));
    ALTER TABLE runs ADD COLUMN trigger_name TEXT;
    UPDATE runs SET (trigger_source, trigger_name) = ('schedule', (
      SELECT s.name FROM schedule_occurrences o JOIN schedules s ON s.id = o.schedule_id WHERE o.run_id = runs.id
    )) WHERE id IN (SELECT run_id FROM schedule_occurrences WHERE run_id IS NOT NULL);
    UPDATE runs SET (trigger_source, trigger_name) = ('webhook', (
      SELECT w.name FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id WHERE d.run_id = runs.id
    )) WHERE id IN (SELECT run_id FROM webhook_deliveries);
    UPDATE runs SET (trigger_source, trigger_name) = ('composio', (
      SELECT c.name FROM connector_trigger_deliveries d JOIN connector_triggers c ON c.id = d.trigger_id WHERE d.run_id = runs.id
    )) WHERE id IN (SELECT run_id FROM connector_trigger_deliveries);
    UPDATE runs SET trigger_name = (
      SELECT substr(m.text, instr(m.text, ' · ') + 3) FROM group_messages m WHERE m.id = runs.origin_message_id
    ) WHERE trigger_source IS NOT NULL AND EXISTS (
      SELECT 1 FROM group_messages m WHERE m.id = runs.origin_message_id AND m.source = runs.trigger_source AND instr(m.text, ' · ') > 0
    );
    UPDATE runs SET (trigger_source, trigger_name) = (
      SELECT r.trigger_source, r.trigger_name FROM runs r WHERE r.id = runs.parent_run_id
    ) WHERE parent_run_id IN (SELECT id FROM runs WHERE trigger_source IS NOT NULL);
    PRAGMA user_version = 20;
  `));
}

export function migrateBinaryArtifacts(db: Sqlite): void {
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE artifacts_next (
          id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id), name TEXT NOT NULL,
          media_type TEXT NOT NULL CHECK (media_type IN ('text/plain', 'text/markdown', 'application/octet-stream')),
          size INTEGER NOT NULL, created_at TEXT NOT NULL, published INTEGER NOT NULL CHECK (published IN (0, 1)) DEFAULT 0
        ) STRICT;
        INSERT INTO artifacts_next (rowid, id, run_id, name, media_type, size, created_at, published)
        SELECT rowid, id, run_id, name, media_type, size, created_at, published FROM artifacts ORDER BY rowid;
        DROP TABLE artifacts;
        ALTER TABLE artifacts_next RENAME TO artifacts;
        CREATE INDEX artifacts_by_run ON artifacts(run_id);
        PRAGMA user_version = 21;
      `);
      if (db.get("PRAGMA foreign_key_check")) throw new Error("Artifact migration failed foreign key validation");
    });
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

export function migrateBotProfiles(db: Sqlite): void {
  db.transaction(() => db.exec(`
    ALTER TABLE bots ADD COLUMN profile_version INTEGER NOT NULL DEFAULT 1 CHECK (profile_version >= 1);
    ALTER TABLE bots ADD COLUMN avatar BLOB;
    CREATE TABLE bot_profile_revisions (
      bot_id TEXT NOT NULL REFERENCES bots(id), version INTEGER NOT NULL CHECK (version >= 1),
      name TEXT NOT NULL, instructions TEXT NOT NULL, PRIMARY KEY (bot_id, version)
    ) STRICT;
    INSERT INTO bot_profile_revisions SELECT id, profile_version, name, instructions FROM bots;
    ALTER TABLE runs ADD COLUMN bot_profile_version INTEGER NOT NULL DEFAULT 1 CHECK (bot_profile_version >= 1);
    PRAGMA user_version = 22;
  `));
}

export function migrateApplicationCredentials(db: Sqlite): void {
  db.transaction(() => db.exec(`
    ALTER TABLE applications ADD COLUMN allowed_origins TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE app_credentials RENAME TO app_credentials_v22;
    CREATE TABLE app_credentials (
      id TEXT PRIMARY KEY NOT NULL, token_hash TEXT NOT NULL UNIQUE,
      application_id TEXT NOT NULL REFERENCES applications(id), user_id TEXT NOT NULL REFERENCES users(id),
      label TEXT, created_at TEXT, revoked_at TEXT
    ) STRICT;
    INSERT INTO app_credentials (id, token_hash, application_id, user_id)
      SELECT lower(hex(randomblob(16))), token_hash, application_id, user_id FROM app_credentials_v22 ORDER BY rowid;
    DROP TABLE app_credentials_v22;
    CREATE INDEX app_credentials_by_application ON app_credentials(application_id);
    ALTER TABLE connector_links ADD COLUMN credential_id TEXT REFERENCES app_credentials(id);
    ALTER TABLE connector_links ADD COLUMN request_origin TEXT;
    CREATE INDEX runs_by_application ON runs(application_id);
    PRAGMA user_version = 23;
  `));
}

export function migrateServicePrincipals(db: Sqlite): void {
  db.transaction(() => db.exec(`
    ALTER TABLE users ADD COLUMN principal_kind TEXT NOT NULL DEFAULT 'user' CHECK (principal_kind IN ('user', 'service'));
    ALTER TABLE users ADD COLUMN operator_id TEXT REFERENCES users(id);
    ALTER TABLE users ADD COLUMN operator_revision INTEGER NOT NULL DEFAULT 0 CHECK (operator_revision >= 0);
    ALTER TABLE action_requests ADD COLUMN resolved_by TEXT REFERENCES users(id);
    ALTER TABLE action_requests ADD COLUMN resolved_at TEXT;
    PRAGMA user_version = 24;
  `));
}

export function migrateStorageBindings(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE storage_bindings (
      slot TEXT PRIMARY KEY NOT NULL CHECK (slot IN ('memoryStore', 'artifactStore')),
      id TEXT NOT NULL, version TEXT NOT NULL
    ) STRICT;
    PRAGMA user_version = 25;
  `));
}

export function migrateWorkspaces(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE workspaces (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL) STRICT;
    INSERT INTO workspaces VALUES ('local-workspace', 'Local workspace');
    ALTER TABLE users ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'local-workspace';
    ALTER TABLE users ADD COLUMN workspace_role TEXT NOT NULL DEFAULT 'member' CHECK (workspace_role IN ('member', 'admin'));
    ALTER TABLE users ADD COLUMN workspace_removed_at TEXT;
    UPDATE users SET workspace_role = 'admin' WHERE id = 'local-owner';
    ALTER TABLE applications ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'local-workspace';
    ALTER TABLE conversations ADD COLUMN application_id TEXT REFERENCES applications(id);
    CREATE INDEX users_by_workspace ON users(workspace_id);
    CREATE INDEX apps_by_workspace ON applications(workspace_id);
    CREATE TABLE workspace_invitations (
      id TEXT PRIMARY KEY NOT NULL, token_hash TEXT NOT NULL UNIQUE, workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      application_id TEXT NOT NULL REFERENCES applications(id), name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('member', 'admin')), expires_at INTEGER NOT NULL,
      issued_by TEXT NOT NULL REFERENCES users(id), accepted_by TEXT REFERENCES users(id), revoked_at TEXT,
      CHECK (accepted_by IS NULL OR revoked_at IS NULL)
    ) STRICT;
    CREATE INDEX invitations_by_workspace ON workspace_invitations(workspace_id);
    CREATE TABLE artifact_shares (
      id TEXT PRIMARY KEY NOT NULL, artifact_id TEXT NOT NULL REFERENCES artifacts(id),
      application_id TEXT NOT NULL REFERENCES applications(id), user_id TEXT NOT NULL REFERENCES users(id),
      granted_at TEXT NOT NULL, revoked_at TEXT
    ) STRICT;
    CREATE UNIQUE INDEX active_artifact_share ON artifact_shares(artifact_id, application_id, user_id) WHERE revoked_at IS NULL;
    CREATE INDEX recipient_artifact_shares ON artifact_shares(application_id, user_id) WHERE revoked_at IS NULL;
    CREATE TABLE bot_shares (
      id TEXT PRIMARY KEY NOT NULL, bot_id TEXT NOT NULL REFERENCES bots(id),
      application_id TEXT NOT NULL REFERENCES applications(id), user_id TEXT NOT NULL REFERENCES users(id),
      granted_at TEXT NOT NULL, revoked_at TEXT
    ) STRICT;
    CREATE UNIQUE INDEX active_bot_share ON bot_shares(bot_id, application_id, user_id) WHERE revoked_at IS NULL;
    CREATE INDEX recipient_bot_shares ON bot_shares(application_id, user_id) WHERE revoked_at IS NULL;
    PRAGMA user_version = 26;
  `));
}

export function migrateConversationHistory(db: Sqlite): void {
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE conversations_next (
          id TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('private', 'group')),
          bot_id TEXT REFERENCES bots(id), name TEXT, owner_id TEXT NOT NULL REFERENCES users(id),
          application_id TEXT REFERENCES applications(id), workspace_id TEXT NOT NULL REFERENCES workspaces(id),
          CHECK ((kind = 'private' AND bot_id IS NOT NULL AND name IS NULL)
            OR (kind = 'group' AND bot_id IS NULL AND name IS NOT NULL AND application_id IS NULL))
        ) STRICT;
        INSERT INTO conversations_next (rowid, id, kind, bot_id, owner_id, application_id, workspace_id)
        SELECT c.rowid, c.id, 'private', c.bot_id, c.owner_id, c.application_id, u.workspace_id
        FROM conversations c JOIN users u ON u.id = c.owner_id ORDER BY c.rowid;
        INSERT INTO conversations_next (id, kind, name, owner_id, workspace_id)
        SELECT g.id, 'group', g.name, g.owner_id, u.workspace_id
        FROM groups g JOIN users u ON u.id = g.owner_id ORDER BY g.rowid;
        DROP TABLE conversations;
        ALTER TABLE conversations_next RENAME TO conversations;
        CREATE INDEX private_conversations_by_owner ON conversations(owner_id, bot_id) WHERE kind = 'private';
        CREATE TABLE group_keys (id TEXT PRIMARY KEY NOT NULL REFERENCES conversations(id)) STRICT;
        INSERT INTO group_keys SELECT id FROM groups;
        DROP TABLE groups;
        ALTER TABLE group_keys RENAME TO groups;

        CREATE TABLE conversation_members (
          conversation_id TEXT NOT NULL REFERENCES conversations(id), kind TEXT NOT NULL CHECK (kind IN ('user', 'bot')),
          member_id TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
          joined_at TEXT, left_at TEXT, PRIMARY KEY (conversation_id, kind, member_id)
        ) STRICT;
        INSERT INTO conversation_members (rowid, conversation_id, kind, member_id, role)
        SELECT m.rowid, m.group_id, m.kind, m.member_id,
          CASE WHEN m.kind = 'user' AND m.member_id = c.owner_id THEN 'owner' ELSE 'member' END
        FROM group_members m JOIN conversations c ON c.id = m.group_id ORDER BY m.rowid;
        INSERT INTO conversation_members (conversation_id, kind, member_id, role)
        SELECT id, 'user', owner_id, 'owner' FROM conversations WHERE kind = 'private'
        UNION ALL SELECT id, 'bot', bot_id, 'member' FROM conversations WHERE kind = 'private';
        CREATE INDEX active_conversation_members ON conversation_members(kind, member_id, conversation_id) WHERE left_at IS NULL;
        DROP TABLE group_members;

        CREATE TABLE messages_next (
          sequence INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, conversation_id TEXT NOT NULL REFERENCES conversations(id),
          author_kind TEXT NOT NULL CHECK (author_kind IN ('user', 'bot')), author_id TEXT NOT NULL,
          author_name TEXT NOT NULL, text TEXT NOT NULL, mentions TEXT NOT NULL, at TEXT NOT NULL,
          request_key TEXT, run_id TEXT UNIQUE REFERENCES runs(id), source TEXT NOT NULL DEFAULT 'chat',
          attachments TEXT NOT NULL DEFAULT '[]', UNIQUE (conversation_id, author_id, request_key)
        ) STRICT;
        INSERT INTO messages_next (sequence, id, conversation_id, author_kind, author_id, author_name, text, mentions, at,
                                   request_key, run_id, source, attachments)
        SELECT rowid, id, group_id, author_kind, author_id, author_name, text, mentions, at, request_key, run_id, source, attachments
        FROM group_messages ORDER BY rowid;
        DROP TABLE group_messages;
        ALTER TABLE messages_next RENAME TO group_messages;
        ALTER TABLE group_messages RENAME TO messages;
        CREATE INDEX messages_by_conversation ON messages(conversation_id, sequence);

        WITH private_turns AS (
          SELECT r.rowid AS ordinal, r.id, r.conversation_id, r.owner_id, u.name AS author, r.input, r.output,
            r.bot_id, b.name AS bot_name, COALESCE(r.trigger_source, 'chat') AS source, r.state,
            (SELECT MIN(id) FROM events WHERE run_id = r.id) AS start_event,
            (SELECT MAX(id) FROM events WHERE run_id = r.id AND state = 'succeeded') AS end_event
          FROM runs r JOIN users u ON u.id = r.owner_id
          JOIN bot_profile_revisions b ON b.bot_id = r.bot_id AND b.version = r.bot_profile_version
          WHERE r.conversation_id IS NOT NULL AND r.group_id IS NULL
        ), reconstructed AS (
          SELECT 'input-' || id AS id, conversation_id, 'user' AS author_kind, owner_id AS author_id,
            author AS author_name, input AS text, NULL AS run_id, source, start_event AS event_id, ordinal, 0 AS reply
          FROM private_turns
          UNION ALL
          SELECT 'reply-' || id, conversation_id, 'bot', bot_id, bot_name, output, id, 'chat', end_event, ordinal, 1
          FROM private_turns WHERE state = 'succeeded' AND output IS NOT NULL AND output <> ''
        )
        INSERT INTO messages (id, conversation_id, author_kind, author_id, author_name, text, mentions, at, run_id, source)
        SELECT m.id, m.conversation_id, m.author_kind, m.author_id, m.author_name, m.text, '[]',
          COALESCE(e.at, '1970-01-01T00:00:00.000Z'), m.run_id, m.source
        FROM reconstructed m LEFT JOIN events e ON e.id = m.event_id
        ORDER BY m.event_id IS NULL, m.event_id, m.ordinal, m.reply;
        UPDATE runs SET origin_message_id = 'input-' || id WHERE conversation_id IS NOT NULL AND group_id IS NULL;
        UPDATE runs SET conversation_id = group_id WHERE group_id IS NOT NULL;
        PRAGMA user_version = 27;
      `);
      if (db.get("PRAGMA foreign_key_check")) throw new Error("Conversation migration failed foreign key validation");
    });
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

export function migrateBotSessions(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE bot_sessions (
      id TEXT PRIMARY KEY NOT NULL,
      conversation_id TEXT NOT NULL REFERENCES conversations(id),
      bot_id TEXT NOT NULL REFERENCES bots(id),
      UNIQUE (conversation_id, bot_id)
    ) STRICT;
    ALTER TABLE agent_requests ADD COLUMN session_id TEXT REFERENCES bot_sessions(id);
    PRAGMA user_version = 28;
  `));
}

export function migrateMessageQuotes(db: Sqlite): void {
  db.transaction(() => db.exec(`
    ALTER TABLE messages ADD COLUMN reply_to_id TEXT REFERENCES messages(id);
    PRAGMA user_version = 29;
  `));
}

export function migrateAutomationRetries(db: Sqlite): void {
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.transaction(() => {
      db.exec(`
        ALTER TABLE runs ADD COLUMN queue_order INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE runs ADD COLUMN desktop_input_started INTEGER NOT NULL DEFAULT 0 CHECK (desktop_input_started IN (0, 1));
        UPDATE runs SET queue_order = COALESCE((SELECT MIN(id) FROM events WHERE run_id = runs.id), rowid);
        CREATE TABLE automation_retries (
          run_id TEXT NOT NULL REFERENCES runs(id), request_key TEXT NOT NULL, PRIMARY KEY (run_id, request_key)
        ) STRICT;

        CREATE TABLE tool_calls_next (
          id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id), continuation TEXT NOT NULL,
          interrupt_id TEXT NOT NULL, model_call_id TEXT NOT NULL, name TEXT NOT NULL, version TEXT NOT NULL,
          parameters TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('ready', 'pending', 'executing', 'complete', 'denied', 'failed', 'unknown')),
          content TEXT, binding TEXT, attempt INTEGER NOT NULL CHECK (attempt >= 0),
          effect TEXT CHECK (effect IN ('read', 'write', 'user_input', 'desktop', 'handoff')),
          UNIQUE (run_id, attempt, interrupt_id), UNIQUE (run_id, attempt, model_call_id)
        ) STRICT;
        INSERT INTO tool_calls_next (rowid, id, run_id, continuation, interrupt_id, model_call_id, name, version,
          parameters, status, content, binding, attempt)
        SELECT c.rowid, c.id, c.run_id, c.continuation, c.interrupt_id, c.model_call_id, c.name, c.version,
          c.parameters, c.status, c.content, c.binding, r.execution_attempt
        FROM tool_calls c JOIN runs r ON r.id = c.run_id ORDER BY c.rowid;
        DROP TABLE tool_calls;
        ALTER TABLE tool_calls_next RENAME TO tool_calls;
        CREATE INDEX tool_calls_by_pause ON tool_calls(run_id, continuation, status);

        UPDATE events SET payload = json_set(COALESCE(payload, '{}'), '$.error', (SELECT error FROM runs WHERE id = events.run_id))
          WHERE id IN (
            SELECT MAX(e.id) FROM runs r JOIN events e ON e.run_id = r.id AND e.state = r.state
            WHERE r.state IN ('failed', 'interrupted') AND r.error IS NOT NULL AND r.error != 'cancelled'
            GROUP BY r.id
          );
        PRAGMA user_version = 30;
      `);
      if (db.get("PRAGMA foreign_key_check")) throw new Error("Automation retry migration failed foreign key validation");
    });
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

export function migrateActionInbox(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE INDEX IF NOT EXISTS events_by_action ON events(id) WHERE kind IN ('action.required', 'action.resolved', 'action.expired');
    PRAGMA user_version = 31;
  `));
}

export function migrateDesktopWait(db: Sqlite): void {
  db.transaction(() => db.exec(`
    ALTER TABLE tool_pauses ADD COLUMN desktop_retry_at INTEGER;
    PRAGMA user_version = 32;
  `));
}

export function migrateComputerReservation(db: Sqlite): void {
  db.transaction(() => db.exec(`
    ALTER TABLE bot_computers ADD COLUMN reserved_run_id TEXT REFERENCES runs(id);
    PRAGMA user_version = 33;
  `));
}

export function migrateWebhookAuthentication(db: Sqlite): void {
  db.transaction(() => db.exec(`
    ALTER TABLE webhooks ADD COLUMN authentication TEXT NOT NULL DEFAULT 'hmac-sha256'
      CHECK (authentication IN ('hmac-sha256', 'bearer'));
    PRAGMA user_version = 34;
  `));
}

export function migrateDesktopRevision(db: Sqlite): void {
  db.transaction(() => db.exec(`
    ALTER TABLE runs ADD COLUMN desktop_revision TEXT;
    PRAGMA user_version = 35;
  `));
}

export function migrateAgentToolBindings(db: Sqlite): void {
  db.transaction(() => db.exec(`
    ALTER TABLE agent_requests ADD COLUMN tool_bindings TEXT;
    PRAGMA user_version = 36;
  `));
}

export function migrateAgentMemoryReferences(db: Sqlite): void {
  db.transaction(() => db.exec(`
    ALTER TABLE agent_requests ADD COLUMN memory_ids TEXT;
    PRAGMA user_version = 37;
  `));
}

export function migrateRunAttemptExecutions(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS run_attempt_executions (
      run_id TEXT NOT NULL REFERENCES runs(id), attempt INTEGER NOT NULL,
      execution_id TEXT NOT NULL, worker_id TEXT, PRIMARY KEY (run_id, attempt)
    ) STRICT;
    INSERT OR IGNORE INTO run_attempt_executions (run_id, attempt, execution_id, worker_id)
      SELECT r.id, r.execution_attempt, lease.id, lease.worker_id FROM run_leases lease JOIN runs r ON r.id = lease.run_id;
    PRAGMA user_version = 38;
  `));
}

export function migrateConversationCreationRequests(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_creation_requests (
      owner_id TEXT NOT NULL, bot_id TEXT NOT NULL, application_scope TEXT NOT NULL,
      request_key TEXT NOT NULL, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      PRIMARY KEY (owner_id, bot_id, application_scope, request_key)
    ) STRICT;
    PRAGMA user_version = 39;
  `));
}

export function migrateConnectorRevocationReceipts(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS connector_revocation_receipts (
      connection_id TEXT PRIMARY KEY NOT NULL REFERENCES connector_accounts(id) ON DELETE CASCADE,
      confirmed_at TEXT NOT NULL
    ) STRICT;
    PRAGMA user_version = 40;
  `));
}

export function migrateConnectorTriggerDisableReceipts(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS connector_trigger_disable_receipts (
      trigger_id TEXT PRIMARY KEY NOT NULL REFERENCES connector_triggers(id) ON DELETE CASCADE,
      confirmed_at TEXT NOT NULL
    ) STRICT;
    PRAGMA user_version = 41;
  `));
}

export function migrateUndispatchedRunLeases(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS undispatched_run_leases (
      lease_id TEXT PRIMARY KEY NOT NULL REFERENCES run_leases(id) ON DELETE CASCADE
    ) STRICT;
    PRAGMA user_version = 42;
  `));
}

export function migrateAgentPauseReceipts(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS agent_pause_receipts (
      execution_id TEXT PRIMARY KEY NOT NULL, event_id TEXT NOT NULL REFERENCES agent_events(event_id), tool_digest TEXT NOT NULL
    ) STRICT;
    PRAGMA user_version = 43;
  `));
}

export function migrateArtifactDigests(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS artifact_digests (
      artifact_id TEXT PRIMARY KEY NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE, sha256 TEXT NOT NULL
    ) STRICT;
    PRAGMA user_version = 44;
  `));
}

export function migrateAutomationHistoryIndexes(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE INDEX IF NOT EXISTS schedule_history_by_rule ON schedule_occurrences(schedule_id);
    CREATE INDEX IF NOT EXISTS webhook_history_by_rule ON webhook_deliveries(webhook_id);
    CREATE INDEX IF NOT EXISTS connector_history_by_rule ON connector_trigger_deliveries(trigger_id);
    PRAGMA user_version = 45;
  `));
}

export function migrateConversationPreviewIndex(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE INDEX IF NOT EXISTS messages_manual_preview ON messages(conversation_id, sequence)
      WHERE author_kind = 'user' AND source = 'chat';
    PRAGMA user_version = 46;
  `));
}

export function migrateBotCreationRequests(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS bot_creation_requests (
      owner_id TEXT NOT NULL, application_scope TEXT NOT NULL, request_key TEXT NOT NULL,
      request_hash TEXT NOT NULL, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      PRIMARY KEY (owner_id, application_scope, request_key)
    ) STRICT;
    PRAGMA user_version = 47;
  `));
}

export function migrateScheduleCreationRequests(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS schedule_creation_requests (
      owner_id TEXT NOT NULL, application_scope TEXT NOT NULL, request_key TEXT NOT NULL,
      request_hash TEXT NOT NULL, schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
      PRIMARY KEY (owner_id, application_scope, request_key)
    ) STRICT;
    PRAGMA user_version = 48;
  `));
}

export function migrateWebhookCreationRequests(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS webhook_creation_requests (
      owner_id TEXT NOT NULL, application_scope TEXT NOT NULL, request_key TEXT NOT NULL,
      request_hash TEXT NOT NULL, webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
      PRIMARY KEY (owner_id, application_scope, request_key)
    ) STRICT;
    PRAGMA user_version = 49;
  `));
}

export function migrateConnectorTriggerCreationRequests(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS connector_trigger_creation_requests (
      owner_id TEXT NOT NULL, application_scope TEXT NOT NULL, request_key TEXT NOT NULL,
      request_hash TEXT NOT NULL, trigger_id TEXT REFERENCES connector_triggers(id) ON DELETE CASCADE,
      retry_binding TEXT, upsert_hash TEXT NOT NULL, superseded INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (owner_id, application_scope, request_key)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS connector_trigger_creation_requests_by_rule ON connector_trigger_creation_requests(trigger_id);
    CREATE INDEX IF NOT EXISTS connector_trigger_pending_upserts ON connector_trigger_creation_requests(upsert_hash)
      WHERE trigger_id IS NULL AND superseded = 0;
    PRAGMA user_version = 50;
  `));
}

export function migrateComputerHandbackReceipts(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS computer_handback_receipts (
      computer_id TEXT NOT NULL REFERENCES bot_computers(id) ON DELETE CASCADE,
      lease_digest BLOB NOT NULL, holder TEXT NOT NULL, expires_at INTEGER NOT NULL,
      PRIMARY KEY (computer_id, lease_digest)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS computer_handback_receipts_expiry ON computer_handback_receipts(expires_at);
    PRAGMA user_version = 51;
  `));
}

export function migrateWebhookRotationRequests(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS webhook_rotation_requests (
      webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
      application_scope TEXT NOT NULL, request_key TEXT NOT NULL, replacement_hash TEXT NOT NULL,
      PRIMARY KEY (webhook_id, application_scope, request_key),
      UNIQUE (webhook_id, replacement_hash)
    ) STRICT;
    PRAGMA user_version = 52;
  `));
}

export function migrateConnectorTriggerRebinding(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS connector_trigger_rebindings (
      trigger_id TEXT PRIMARY KEY NOT NULL REFERENCES connector_triggers(id) ON DELETE CASCADE,
      rebound_at INTEGER NOT NULL
    ) STRICT;
    PRAGMA user_version = 53;
  `));
}

export function migrateArtifactUploads(db: Sqlite): void {
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE artifacts_next (
          id TEXT PRIMARY KEY NOT NULL, run_id TEXT REFERENCES runs(id), name TEXT NOT NULL,
          media_type TEXT NOT NULL CHECK (media_type IN (
            'text/plain', 'text/markdown', 'application/octet-stream', 'image/png', 'image/jpeg', 'image/webp'
          )),
          size INTEGER NOT NULL, created_at TEXT NOT NULL, published INTEGER NOT NULL CHECK (published IN (0, 1)) DEFAULT 0
        ) STRICT;
        INSERT INTO artifacts_next (rowid, id, run_id, name, media_type, size, created_at, published)
        SELECT rowid, id, run_id, name, media_type, size, created_at, published FROM artifacts ORDER BY rowid;
        DROP TABLE artifacts;
        ALTER TABLE artifacts_next RENAME TO artifacts;
        CREATE INDEX artifacts_by_run ON artifacts(run_id);
        CREATE TABLE IF NOT EXISTS artifact_uploads (
          artifact_id TEXT PRIMARY KEY NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
          owner_id TEXT NOT NULL, application_id TEXT NOT NULL, request_key TEXT NOT NULL,
          group_id TEXT REFERENCES groups(id),
          UNIQUE (owner_id, application_id, request_key)
        ) STRICT;
        PRAGMA user_version = 54;
      `);
      if (db.get("PRAGMA foreign_key_check")) throw new Error("Artifact upload migration failed foreign key validation");
    });
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

export function migrateMemoryCapture(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS bot_memory_capture (
      bot_id TEXT PRIMARY KEY NOT NULL REFERENCES bots(id) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS memory_capture_jobs (
      run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id),
      implementation TEXT NOT NULL, available_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, lease TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS memory_capture_due ON memory_capture_jobs(implementation, available_at);
    CREATE TABLE IF NOT EXISTS memory_capture_receipts (
      run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS memory_capture_fingerprints (
      bot_id TEXT NOT NULL REFERENCES bots(id), digest TEXT NOT NULL,
      PRIMARY KEY (bot_id, digest)
    ) STRICT;
    PRAGMA user_version = 55;
  `));
}

export function migrateBotModels(db: Sqlite): void {
  db.transaction(() => {
    for (const table of ["bots", "bot_profile_revisions", "runs"]) {
      if (!db.get("SELECT 1 FROM pragma_table_info(?) WHERE name = 'model'", table)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN model TEXT`);
      }
    }
    db.exec("PRAGMA user_version = 56");
  });
}

export function migrateToolResultImages(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS tool_result_images (
      call_id TEXT PRIMARY KEY NOT NULL REFERENCES tool_calls(id) ON DELETE CASCADE,
      digest TEXT NOT NULL,
      data TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS tool_result_images_digest ON tool_result_images(digest);
    PRAGMA user_version = 57;
  `));
}

export function migrateRunSteering(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS run_steering (
      id TEXT PRIMARY KEY NOT NULL,
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      attempt INTEGER NOT NULL,
      request_key TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      offered_at TEXT,
      received_at TEXT,
      UNIQUE (run_id, request_key)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS run_steering_attempt ON run_steering(run_id, attempt);
    PRAGMA user_version = 58;
  `));
}

export function migrateModelUsage(db: Sqlite): void {
  db.transaction(() => {
    for (const [column, declaration] of [
      ["attempt", "INTEGER"],
      ["purpose", "TEXT NOT NULL DEFAULT 'agent'"],
      ["model_id", "TEXT"],
      ["started_at", "INTEGER"],
      ["denied", "INTEGER NOT NULL DEFAULT 0"],
    ]) {
      if (!db.get("SELECT 1 FROM pragma_table_info('agent_model_calls') WHERE name = ?", column)) {
        db.exec(`ALTER TABLE agent_model_calls ADD COLUMN ${column} ${declaration}`);
      }
    }
    db.exec(`CREATE INDEX IF NOT EXISTS agent_model_calls_started_at ON agent_model_calls(started_at);
      CREATE INDEX IF NOT EXISTS agent_model_calls_attempt ON agent_model_calls(run_id, attempt);
      PRAGMA user_version = 59;`);
  });
}

export function migrateOneTimeFollowUps(db: Sqlite): void {
  db.transaction(() => {
    if (!db.get("SELECT 1 FROM pragma_table_info('schedules') WHERE name = 'catch_up'")) {
      db.exec("ALTER TABLE schedules ADD COLUMN catch_up INTEGER NOT NULL DEFAULT 0 CHECK(catch_up IN (0, 1))");
    }
    db.exec("PRAGMA user_version = 60");
  });
}

export function migrateGroupRoutes(db: Sqlite): void {
  db.transaction(() => {
    if (!db.get("SELECT 1 FROM pragma_table_info('messages') WHERE name = 'group_route'")) {
      db.exec("ALTER TABLE messages ADD COLUMN group_route TEXT CHECK(group_route IS NULL OR json_valid(group_route))");
    }
    db.exec("PRAGMA user_version = 61");
  });
}

export function migrateGroupTeamTasks(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS group_team_tasks (
      coordinator_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      draft_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      policy_id TEXT NOT NULL, policy_version TEXT NOT NULL, allowed_tools TEXT NOT NULL CHECK(json_valid(allowed_tools)),
      revision INTEGER NOT NULL DEFAULT 0 CHECK(revision IN (0, 1)),
      decision TEXT NOT NULL DEFAULT 'pending' CHECK(decision IN ('pending', 'accepted', 'rejected', 'superseded'))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS group_team_tasks_coordinator ON group_team_tasks(coordinator_id);
    PRAGMA user_version = 62;
  `));
}

export function migrateTaskIntermediates(db: Sqlite): void {
  db.transaction(() => {
    if (!db.get("SELECT 1 FROM pragma_table_info('artifacts') WHERE name = 'intermediate'")) {
      db.exec("ALTER TABLE artifacts ADD COLUMN intermediate INTEGER NOT NULL DEFAULT 0 CHECK(intermediate IN (0, 1))");
    }
    db.exec("PRAGMA user_version = 63");
  });
}

export function migrateStepTiming(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS step_timing (
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK(kind IN ('model','tool','worker_reconnect')),
      step_id TEXT NOT NULL, started_ms INTEGER NOT NULL, finished_ms INTEGER,
      PRIMARY KEY(run_id, kind, step_id)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS time_tool_start AFTER UPDATE OF status ON tool_calls
      WHEN NEW.status = 'executing' AND OLD.status = 'ready' BEGIN
      INSERT INTO step_timing VALUES (NEW.run_id, 'tool', NEW.id, CAST(unixepoch('subsec')*1000 AS INTEGER), NULL);
    END;
    CREATE TRIGGER IF NOT EXISTS time_tool_finish AFTER UPDATE OF status ON tool_calls
      WHEN OLD.status = 'executing' AND NEW.status <> 'executing' BEGIN
      UPDATE step_timing SET finished_ms = CAST(unixepoch('subsec')*1000 AS INTEGER)
        WHERE run_id = NEW.run_id AND kind = 'tool' AND step_id = NEW.id;
    END;
    PRAGMA user_version = 64;
  `));
}

export function migrateExecutionEvents(db: Sqlite): void {
  db.transaction(() => {
    const initialized = db.get("SELECT 1 FROM sqlite_schema WHERE name = 'run_execution_events' AND type = 'table'");
    db.exec(`
    CREATE TABLE IF NOT EXISTS run_execution_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      attempt INTEGER NOT NULL,
      at TEXT NOT NULL,
      detail TEXT NOT NULL CHECK(json_valid(detail))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS run_execution_events_by_run ON run_execution_events(run_id, id);
    `);
    if (!initialized) db.exec(`
      INSERT INTO run_execution_events(run_id, attempt, at, detail)
      SELECT run_id, COALESCE(json_extract(payload, '$.attempt'), 0), at,
        json_patch(json_object('type', kind, 'state', state),
          json_object('error', json_extract(payload, '$.error'), 'failureStage', json_extract(payload, '$.failureStage')))
      FROM events WHERE kind = 'run.state_changed' ORDER BY id;
    `);
    db.exec(`
    CREATE TRIGGER IF NOT EXISTS execution_event_run_state AFTER INSERT ON events
      WHEN NEW.kind = 'run.state_changed' BEGIN
        INSERT INTO run_execution_events(run_id, attempt, at, detail)
          VALUES (NEW.run_id, COALESCE(json_extract(NEW.payload, '$.attempt'), 0), NEW.at,
            json_patch(json_object('type', NEW.kind, 'state', NEW.state),
              json_object('error', json_extract(NEW.payload, '$.error'), 'failureStage', json_extract(NEW.payload, '$.failureStage'))));
    END;
    CREATE TRIGGER IF NOT EXISTS execution_event_tool_offer AFTER INSERT ON tool_calls BEGIN
      INSERT INTO run_execution_events(run_id, attempt, at, detail)
        VALUES (NEW.run_id, NEW.attempt, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
          json_object('type', 'tool.state_changed', 'callId', NEW.id, 'modelToolCallId', NEW.model_call_id,
            'name', NEW.name, 'status', NEW.status));
    END;
    CREATE TRIGGER IF NOT EXISTS execution_event_tool_state AFTER UPDATE OF status ON tool_calls
      WHEN OLD.status <> NEW.status BEGIN
        INSERT INTO run_execution_events(run_id, attempt, at, detail)
          VALUES (NEW.run_id, NEW.attempt, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
            json_object('type', 'tool.state_changed', 'callId', NEW.id, 'modelToolCallId', NEW.model_call_id,
              'name', NEW.name, 'status', NEW.status));
    END;
    CREATE TRIGGER IF NOT EXISTS execution_event_model_call AFTER INSERT ON agent_model_calls
      WHEN NEW.purpose <> 'memory_capture' BEGIN
        INSERT INTO run_execution_events(run_id, attempt, at, detail)
          VALUES (NEW.run_id, NEW.attempt, strftime('%Y-%m-%dT%H:%M:%fZ', NEW.started_at / 1000.0, 'unixepoch'),
            json_object('type', CASE NEW.denied WHEN 1 THEN 'model.call_denied' ELSE 'model.call_started' END,
              'executionId', NEW.execution_id, 'callId', NEW.call_id, 'modelId', NEW.model_id, 'purpose', NEW.purpose));
    END;
    CREATE TRIGGER IF NOT EXISTS execution_event_model_usage AFTER UPDATE OF usage ON agent_model_calls
      WHEN OLD.usage IS NULL AND NEW.usage IS NOT NULL AND NEW.purpose <> 'memory_capture' BEGIN
        INSERT INTO run_execution_events(run_id, attempt, at, detail)
          VALUES (NEW.run_id, NEW.attempt, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
            json_object('type', 'model.usage_reported', 'executionId', NEW.execution_id, 'callId', NEW.call_id,
              'purpose', NEW.purpose, 'usage', json(CASE json_extract(NEW.usage, '$.status') WHEN 'known' THEN
                json_object('status', 'known', 'inputTokens', json_extract(NEW.usage, '$.input_tokens'),
                  'outputTokens', json_extract(NEW.usage, '$.output_tokens'))
                ELSE json_object('status', 'unknown') END)));
    END;
    PRAGMA user_version = 65;
    `);
  });
}

export function migrateHostExecutions(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS host_executions (
      run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      profile_id TEXT NOT NULL, profile_version TEXT NOT NULL,
      route_version TEXT,
      request TEXT NOT NULL CHECK(json_valid(request))
    ) STRICT;
    PRAGMA user_version = 66;
  `));
}

export function migrateHostToolWaits(db: Sqlite): void {
  db.transaction(() => {
    if (!db.get("SELECT 1 FROM pragma_table_info('tool_calls') WHERE name = 'host_approval'")) {
      db.exec("ALTER TABLE tool_calls ADD COLUMN host_approval INTEGER NOT NULL DEFAULT 0 CHECK(host_approval IN (0, 1))");
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS host_tool_waits (
        call_id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL REFERENCES host_executions(run_id) ON DELETE CASCADE,
        attempt INTEGER NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('approval', 'job', 'child')),
        reference TEXT NOT NULL, expires_at INTEGER NOT NULL,
        child_run_id TEXT UNIQUE REFERENCES host_executions(run_id),
        resolution_hash TEXT, cancelled INTEGER NOT NULL DEFAULT 0 CHECK(cancelled IN (0, 1))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS host_tool_waits_run ON host_tool_waits(run_id, attempt)
        WHERE resolution_hash IS NULL AND cancelled = 0;
      PRAGMA user_version = 67;
    `);
  });
}

export function migrateSubmittedHostTools(db: Sqlite): void {
  db.transaction(() => {
    if (!db.get("SELECT 1 FROM pragma_table_info('host_executions') WHERE name = 'submitted_tool_catalog'")) {
      db.exec("ALTER TABLE host_executions ADD COLUMN submitted_tool_catalog TEXT CHECK(json_valid(submitted_tool_catalog))");
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS host_tool_claims (
        call_id TEXT PRIMARY KEY NOT NULL REFERENCES host_tool_waits(call_id) ON DELETE CASCADE,
        claimant TEXT
      ) STRICT;
      PRAGMA user_version = 68;
    `);
  });
}

export function migrateToolMemoryReferences(db: Sqlite): void {
  db.transaction(() => {
    if (!db.get("SELECT 1 FROM pragma_table_info('tool_calls') WHERE name = 'memory_refs'")) {
      db.exec("ALTER TABLE tool_calls ADD COLUMN memory_refs TEXT CHECK(json_valid(memory_refs))");
      // Older search providers used the public matches envelope instead of a separate receipt.
      db.exec(`UPDATE tool_calls SET memory_refs = json_extract(content, '$.matches')
        WHERE name = 'search_bot_memory' AND status = 'complete' AND json_valid(content)
          AND CASE WHEN json_valid(content) THEN json_type(content, '$.matches') = 'array' END
          AND NOT EXISTS (SELECT 1 FROM host_executions h WHERE h.run_id = tool_calls.run_id)`);
    }
    db.exec("CREATE INDEX IF NOT EXISTS memories_active_pins ON memories(bot_id, pinned) WHERE deleted_at IS NULL");
    db.exec("PRAGMA user_version = 69");
  });
}

export function migrateSubagents(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS subagent_tasks (
      child_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      root_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      attempt INTEGER NOT NULL, name TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('spawn','fork')),
      role TEXT NOT NULL CHECK(role IN ('research','review')), wait_call TEXT UNIQUE,
      UNIQUE(root_id, attempt, name)
    ) STRICT;
    PRAGMA user_version = 70;
  `));
}

export function migrateMemoryIndex(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(terms);
    CREATE TRIGGER IF NOT EXISTS memory_fts_add AFTER INSERT ON memories WHEN new.deleted_at IS NULL BEGIN
      INSERT INTO memory_fts(rowid, terms) VALUES(new.rowid, memory_terms(new.text || ' ' || new.tags));
    END;
    CREATE TRIGGER IF NOT EXISTS memory_fts_edit AFTER UPDATE ON memories BEGIN
      DELETE FROM memory_fts WHERE rowid = old.rowid;
      INSERT INTO memory_fts(rowid, terms) SELECT new.rowid, memory_terms(new.text || ' ' || new.tags) WHERE new.deleted_at IS NULL;
    END;
    CREATE TRIGGER IF NOT EXISTS memory_fts_delete AFTER DELETE ON memories BEGIN
      DELETE FROM memory_fts WHERE rowid = old.rowid;
    END;
    CREATE TABLE IF NOT EXISTS memory_index_progress(cursor INTEGER NOT NULL);
    INSERT INTO memory_index_progress SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM memory_index_progress);
    PRAGMA user_version = 71;
  `));
}

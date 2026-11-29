import { Sqlite, migrateV1 } from "../../packages/persistence/dist/database.js";

export function revertApplicationCredentials(db) {
  revertServicePrincipals(db);
  db.exec(`
    ALTER TABLE connector_links DROP COLUMN credential_id;
    ALTER TABLE connector_links DROP COLUMN request_origin;
    ALTER TABLE applications DROP COLUMN allowed_origins;
    CREATE TABLE app_credentials_v22 (
      token_hash TEXT PRIMARY KEY NOT NULL, application_id TEXT NOT NULL REFERENCES applications(id),
      user_id TEXT NOT NULL REFERENCES users(id)
    ) STRICT;
    INSERT INTO app_credentials_v22 SELECT token_hash, application_id, user_id FROM app_credentials ORDER BY rowid;
    DROP TABLE app_credentials;
    ALTER TABLE app_credentials_v22 RENAME TO app_credentials;
    DROP INDEX runs_by_application;
  `);
}

export function revertServicePrincipals(db) {
  revertConversationHistory(db);
  db.exec(`
    DROP TABLE bot_shares;
    DROP TABLE artifact_shares;
    DROP TABLE workspace_invitations;
    DROP INDEX users_by_workspace;
    DROP INDEX apps_by_workspace;
    ALTER TABLE users DROP COLUMN workspace_id;
    ALTER TABLE users DROP COLUMN workspace_role;
    ALTER TABLE users DROP COLUMN workspace_removed_at;
    ALTER TABLE applications DROP COLUMN workspace_id;
    ALTER TABLE conversations DROP COLUMN application_id;
    DROP TABLE workspaces;
    DROP TABLE storage_bindings;
    ALTER TABLE action_requests DROP COLUMN resolved_at;
    ALTER TABLE action_requests DROP COLUMN resolved_by;
    ALTER TABLE users DROP COLUMN operator_id;
    ALTER TABLE users DROP COLUMN operator_revision;
    ALTER TABLE users DROP COLUMN principal_kind;
  `);
}

export function revertBotSessions(db) {
  revertAutomationRetries(db);
  db.exec(`
    ALTER TABLE messages DROP COLUMN reply_to_id;
    ALTER TABLE agent_requests DROP COLUMN session_id;
    DROP TABLE bot_sessions;
    PRAGMA user_version = 27;
  `);
}

function revertAutomationRetries(db) {
  const foreignKeys = db.prepare("PRAGMA foreign_keys").get().foreign_keys;
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.exec(`
      ALTER TABLE webhooks DROP COLUMN authentication;
      ALTER TABLE runs DROP COLUMN desktop_revision;
      ALTER TABLE agent_requests DROP COLUMN tool_bindings;
      ALTER TABLE agent_requests DROP COLUMN memory_ids;
      ALTER TABLE bot_computers DROP COLUMN reserved_run_id;
      ALTER TABLE tool_pauses DROP COLUMN desktop_retry_at;
      DROP TABLE automation_retries;
      ALTER TABLE runs DROP COLUMN queue_order;
      ALTER TABLE runs DROP COLUMN desktop_input_started;
      CREATE TABLE tool_calls_before_retry (
        id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id), continuation TEXT NOT NULL,
        interrupt_id TEXT NOT NULL, model_call_id TEXT NOT NULL, name TEXT NOT NULL, version TEXT NOT NULL,
        parameters TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('ready', 'pending', 'executing', 'complete', 'denied', 'failed', 'unknown')),
        content TEXT, binding TEXT, UNIQUE (run_id, interrupt_id), UNIQUE (run_id, model_call_id)
      ) STRICT;
      INSERT INTO tool_calls_before_retry (rowid, id, run_id, continuation, interrupt_id, model_call_id, name, version,
        parameters, status, content, binding)
      SELECT rowid, id, run_id, continuation, interrupt_id, model_call_id, name, version, parameters, status, content, binding
      FROM tool_calls ORDER BY rowid;
      DROP TABLE tool_calls;
      ALTER TABLE tool_calls_before_retry RENAME TO tool_calls;
      CREATE INDEX tool_calls_by_pause ON tool_calls(run_id, continuation, status);
      PRAGMA user_version = 29;
    `);
  } finally {
    db.exec(foreignKeys ? "PRAGMA foreign_keys = ON" : "PRAGMA foreign_keys = OFF");
  }
}

function revertConversationHistory(db) {
  revertBotSessions(db);
  const foreignKeys = db.prepare("PRAGMA foreign_keys").get().foreign_keys;
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.exec(`
      CREATE TABLE group_members (
        group_id TEXT NOT NULL REFERENCES groups(id), kind TEXT NOT NULL CHECK (kind IN ('user', 'bot')),
        member_id TEXT NOT NULL, PRIMARY KEY (group_id, kind, member_id)
      ) STRICT;
      CREATE INDEX group_members_by_identity ON group_members(kind, member_id);
      INSERT INTO group_members (rowid, group_id, kind, member_id)
      SELECT m.rowid, m.conversation_id, m.kind, m.member_id FROM conversation_members m
      JOIN conversations c ON c.id = m.conversation_id WHERE c.kind = 'group' AND m.left_at IS NULL;
      DROP TABLE conversation_members;

      UPDATE runs SET origin_message_id = NULL WHERE group_id IS NULL;
      UPDATE runs SET conversation_id = NULL WHERE group_id IS NOT NULL;
      ALTER TABLE messages RENAME TO group_messages;
      CREATE TABLE group_messages_old (
        id TEXT PRIMARY KEY NOT NULL, group_id TEXT NOT NULL REFERENCES groups(id),
        author_kind TEXT NOT NULL CHECK (author_kind IN ('user', 'bot')), author_id TEXT NOT NULL,
        author_name TEXT NOT NULL, text TEXT NOT NULL, mentions TEXT NOT NULL, at TEXT NOT NULL,
        request_key TEXT, run_id TEXT UNIQUE REFERENCES runs(id), source TEXT NOT NULL DEFAULT 'chat',
        attachments TEXT NOT NULL DEFAULT '[]', UNIQUE (group_id, author_id, request_key)
      ) STRICT;
      INSERT INTO group_messages_old (rowid, id, group_id, author_kind, author_id, author_name,
        text, mentions, at, request_key, run_id, source, attachments)
      SELECT m.rowid, m.id, m.conversation_id, m.author_kind, m.author_id, m.author_name,
        m.text, m.mentions, m.at, m.request_key, m.run_id, m.source, m.attachments
        FROM group_messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.kind = 'group';
      DROP TABLE group_messages;
      ALTER TABLE group_messages_old RENAME TO group_messages;
      CREATE INDEX group_messages_by_group ON group_messages(group_id);

      CREATE TABLE groups_old (
        id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, owner_id TEXT NOT NULL REFERENCES users(id)
      ) STRICT;
      INSERT INTO groups_old SELECT id, name, owner_id FROM conversations WHERE kind = 'group' ORDER BY rowid;
      DROP TABLE groups;
      ALTER TABLE groups_old RENAME TO groups;

      CREATE TABLE conversations_old (
        id TEXT PRIMARY KEY NOT NULL, bot_id TEXT NOT NULL REFERENCES bots(id),
        owner_id TEXT NOT NULL DEFAULT 'local-owner', application_id TEXT REFERENCES applications(id)
      ) STRICT;
      INSERT INTO conversations_old (rowid, id, bot_id, owner_id, application_id)
      SELECT rowid, id, bot_id, owner_id, application_id FROM conversations WHERE kind = 'private';
      DROP TABLE conversations;
      ALTER TABLE conversations_old RENAME TO conversations;
    `);
  } finally {
    db.exec(foreignKeys ? "PRAGMA foreign_keys = ON" : "PRAGMA foreign_keys = OFF");
  }
}

export function seedLegacyDatabase(path) {
  const db = new Sqlite(path);
  try {
    migrateV1(db);
    db.exec(`
      INSERT INTO bots VALUES ('legacy-bot', 'Legacy', 'Legacy instructions');
      INSERT INTO conversations VALUES ('legacy-private', 'legacy-bot');
      INSERT INTO memories VALUES ('legacy-memory', 'legacy-bot', 'old note');
      INSERT INTO runs VALUES ('legacy-run', 'legacy-bot', 'legacy-private', 'hello', 'succeeded', 'old answer', NULL, 'old-key');
      INSERT INTO events (run_id, state, at) VALUES ('legacy-run', 'succeeded', '2026-11-28T00:00:00Z');
    `);
  } finally { db.close(); }
}

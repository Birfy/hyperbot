import { Sqlite, migrateV1 } from "../../apps/server/dist/database.js";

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

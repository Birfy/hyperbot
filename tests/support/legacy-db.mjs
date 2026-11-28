import { Sqlite, migrateV1 } from "../../apps/server/dist/database.js";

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

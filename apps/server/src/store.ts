import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Bot, Conversation, Memory, Run, RunEvent, RunState, Turn } from "@hyperbot/contracts";
import type { MemoryStore } from "@hyperbot/core";

type SqlValue = string | number | null;
const runColumns = "id, bot_id AS botId, conversation_id AS conversationId, input, state, output, error";
const memoryColumns = "id, bot_id AS botId, text";

export class Store implements MemoryStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;");
    const version = this.get<{ user_version: number }>("PRAGMA user_version")?.user_version;
    if (version === 0) this.migrate();
    else if (version !== 1) throw new Error("Unsupported Hyperbot database version");
  }

  private migrate(): void {
    this.db.exec(`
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

  private get<T>(sql: string, ...values: SqlValue[]): T | undefined {
    return this.db.prepare(sql).get(...values) as T | undefined;
  }

  private all<T>(sql: string, ...values: SqlValue[]): T[] {
    return this.db.prepare(sql).all(...values) as T[];
  }

  private transaction<T>(action: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  createBot(name: string, instructions: string): Bot {
    const bot = { id: randomUUID(), name, instructions };
    this.db.prepare("INSERT INTO bots VALUES (?, ?, ?)").run(bot.id, bot.name, bot.instructions);
    return bot;
  }

  getBot(id: string): Bot | undefined {
    return this.get("SELECT id, name, instructions FROM bots WHERE id = ?", id);
  }

  listBots(): Bot[] {
    return this.all("SELECT id, name, instructions FROM bots ORDER BY rowid");
  }

  createConversation(botId: string): Conversation {
    const conversation = { id: randomUUID(), botId };
    this.db.prepare("INSERT INTO conversations VALUES (?, ?)").run(conversation.id, botId);
    return conversation;
  }

  getConversation(id: string): Conversation | undefined {
    return this.get("SELECT id, bot_id AS botId FROM conversations WHERE id = ?", id);
  }

  getRun(id: string): Run | undefined {
    return this.get(`SELECT ${runColumns} FROM runs WHERE id = ?`, id);
  }

  listRuns(conversationId: string): Run[] {
    return this.all(`SELECT ${runColumns} FROM runs WHERE conversation_id = ? ORDER BY rowid`, conversationId);
  }

  enqueue(botId: string, conversationId: string | null, input: string, key: string) {
    return this.transaction(() => {
      const existing = this.get<Run>(`SELECT ${runColumns} FROM runs WHERE request_key = ?`, key);
      if (existing) {
        if (existing.botId !== botId || existing.conversationId !== conversationId || existing.input !== input) {
          return undefined;
        }
        return { run: existing, created: false };
      }
      const run: Run = { id: randomUUID(), botId, conversationId, input, state: "queued", output: null, error: null };
      this.db.prepare(`
        INSERT INTO runs (id, bot_id, conversation_id, input, state, request_key)
        VALUES (?, ?, ?, ?, 'queued', ?)
      `).run(run.id, botId, conversationId, input, key);
      this.addEvent(run.id, "queued");
      return { run, created: true };
    });
  }

  claim(): Run | undefined {
    return this.transaction(() => {
      const run = this.get<Run>(`SELECT ${runColumns} FROM runs WHERE state = 'queued' ORDER BY rowid LIMIT 1`);
      if (!run) return undefined;
      this.db.prepare("UPDATE runs SET state = 'running' WHERE id = ?").run(run.id);
      this.addEvent(run.id, "running");
      return { ...run, state: "running" };
    });
  }

  finish(id: string, state: "succeeded" | "failed", output: string | null, error: string | null): void {
    this.transaction(() => {
      const change = this.db.prepare(
        "UPDATE runs SET state = ?, output = ?, error = ? WHERE id = ? AND state = 'running'",
      ).run(state, output, error, id);
      if (change.changes) this.addEvent(id, state);
    });
  }

  interruptStaleRuns(): void {
    this.transaction(() => {
      const stale = this.all<{ id: string }>("SELECT id FROM runs WHERE state = 'running'");
      this.db.prepare("UPDATE runs SET state = 'interrupted', error = 'host_restarted' WHERE state = 'running'").run();
      for (const { id } of stale) this.addEvent(id, "interrupted");
    });
  }

  turnsBefore(run: Run): Turn[] {
    if (!run.conversationId) return [];
    return this.all<Turn>(`
      SELECT input, output FROM runs WHERE conversation_id = ? AND state = 'succeeded'
      AND rowid < (SELECT rowid FROM runs WHERE id = ?) ORDER BY rowid DESC LIMIT 32
    `, run.conversationId, run.id).reverse();
  }

  private addEvent(runId: string, state: RunState): void {
    this.db.prepare("INSERT INTO events (run_id, state, at) VALUES (?, ?, ?)").run(
      runId, state, new Date().toISOString(),
    );
  }

  eventsAfter(runId: string, cursor: number): RunEvent[] {
    return this.all(`
      SELECT id, 'run.state_changed' AS type, run_id AS runId, state, at FROM events
      WHERE run_id = ? AND id > ? ORDER BY id
    `, runId, cursor);
  }

  listMemories(botId: string, limit = 500): Memory[] {
    return this.all(`SELECT ${memoryColumns} FROM memories WHERE bot_id = ? ORDER BY rowid DESC LIMIT ?`, botId, limit);
  }

  addMemory(botId: string, text: string): Memory {
    const memory = { id: randomUUID(), botId, text };
    this.db.prepare("INSERT INTO memories VALUES (?, ?, ?)").run(memory.id, botId, text);
    return memory;
  }

  deleteMemory(botId: string, memoryId: string): boolean {
    return !!this.db.prepare("DELETE FROM memories WHERE bot_id = ? AND id = ?").run(botId, memoryId).changes;
  }

  close(): void {
    this.db.close();
  }
}

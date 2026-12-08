import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Memory, MemoryEdit, MemoryRevision, MemorySettings, MemorySource, MemoryVisibility } from "@hyperbot/contracts";
import { memoryKeywordMatcher, type CapturedMemoryChange, type PortableMemoryStore, type StoredMemory } from "@hyperbot/core";
import type { DatabaseSync } from "node:sqlite";

export interface MemoryDatabase extends Pick<DatabaseSync, "prepare" | "exec"> {
  transaction<T>(action: () => T): T;
  get<T>(sql: string, ...values: (string | number | null)[]): T | undefined;
  all<T>(sql: string, ...values: (string | number | null)[]): T[];
}


type MemoryRow = Omit<Memory, "tags" | "pinned" | "createdFrom" | "updatedFrom"> & {
  tags: string;
  pinned: number;
  createdFrom: string;
  updatedFrom: string;
};
const manual: MemorySource = { kind: "manual", userId: null, runId: null, actionId: null };
const select = `SELECT m.id, m.bot_id AS botId, m.text, m.tags, m.visibility, m.pinned, m.version,
  first.at AS createdAt, first.source AS createdFrom, last.at AS updatedAt, last.source AS updatedFrom
  FROM memories m JOIN memory_revisions first ON first.memory_id = m.id AND first.version = 1
  JOIN memory_revisions last ON last.memory_id = m.id AND last.version = m.version`;

function decode({ tags, pinned, createdFrom, updatedFrom, ...row }: MemoryRow): Memory {
  return { ...row, tags: JSON.parse(tags) as string[], pinned: pinned === 1,
    createdFrom: JSON.parse(createdFrom) as MemorySource, updatedFrom: JSON.parse(updatedFrom) as MemorySource };
}

function captureDigest(text: string): string {
  const normalized = text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  return createHash("sha256").update(normalized).digest("hex");
}

type StoredMemoryRow = Omit<StoredMemory, "tags" | "pinned" | "revisions"> & { tags: string; pinned: number };

export class SqliteMemories implements PortableMemoryStore {
  constructor(private db: MemoryDatabase) {}

  listMemories(botId: string, limit = 500, visibility?: MemoryVisibility): Memory[] {
    return this.db.all<MemoryRow>(`${select} WHERE m.bot_id = ? AND m.deleted_at IS NULL
      ${visibility ? "AND m.visibility = ?" : ""} ORDER BY m.pinned DESC, m.rowid DESC LIMIT ?`,
      ...(visibility ? [botId, visibility, limit] : [botId, limit])).map(decode);
  }

  *iterateMemories(botId: string, visibility?: MemoryVisibility): Iterable<Memory> {
    for (const row of this.memoryRows(botId, visibility)) yield decode(row);
  }

  private memoryRows(botId: string, visibility?: MemoryVisibility) {
    return this.db.prepare(`${select} WHERE m.bot_id = ? AND m.deleted_at IS NULL
      ${visibility ? "AND m.visibility = ?" : ""} ORDER BY m.pinned DESC, m.rowid DESC`)
      .iterate(...(visibility ? [botId, visibility] : [botId])) as Iterable<MemoryRow>;
  }

  memoryRevision(): number {
    return this.db.get<{ revision: number }>("SELECT COALESCE(max(rowid), 0) AS revision FROM memory_revisions")!.revision;
  }

  searchMemories(botId: string, query: string, visibility?: MemoryVisibility): Memory[] {
    const terms = indexTerms(query).slice(0, 128);
    if (!terms.length) return [...this.iterateMemories(botId, visibility)];
    const expression = terms.map(term => `"${term}"*`).join(" OR ");
    try {
      return this.db.all<MemoryRow>(`${select} JOIN memory_fts ON memory_fts.rowid = m.rowid
        WHERE memory_fts MATCH ? AND m.bot_id = ? AND m.deleted_at IS NULL ${visibility ? "AND m.visibility = ?" : ""}
        ORDER BY rank, m.rowid DESC LIMIT 256`, expression, botId, ...(visibility ? [visibility] : [])).map(decode);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("memory_fts")) throw error;
      return [...this.iterateMemories(botId, visibility)];
    }
  }

  recallCandidates(botId: string, input: string, recentLimit: number, visibility?: MemoryVisibility): Memory[] {
    const candidates = this.listMemories(botId, recentLimit, visibility);
    if (candidates.length < recentLimit) return candidates;
    const matches = memoryKeywordMatcher(input);
    const seen = new Set(candidates.filter(matches).map(entry => entry.text));
    for (const entry of this.searchMemories(botId, input, visibility)) {
      if (seen.has(entry.text) || !matches(entry)) continue;
      seen.add(entry.text);
      candidates.push(entry);
      if (candidates.length >= recentLimit + 5) break;
    }
    return candidates;
  }

  findMemories(botId: string, exactTextOrId: string): Memory[] {
    const byId = this.get(botId, exactTextOrId);
    if (byId) return [byId];
    return this.db.all<MemoryRow>(`${select} WHERE m.bot_id = ? AND m.deleted_at IS NULL AND m.text = ? LIMIT 2`,
      botId, exactTextOrId).map(decode);
  }

  addMemory(botId: string, text: string, settings: MemorySettings = {}, source: MemorySource = manual): Memory {
    return this.db.transaction(() => this.insert(botId, text, settings, source));
  }

  captureMemories(botId: string, texts: readonly string[], source: MemorySource & { runId: string }): void {
    this.reconcileCapturedMemories(botId, texts.map((text) => ({ text })), source);
  }

  reconcileCapturedMemories(botId: string, changes: readonly CapturedMemoryChange[], source: MemorySource & { runId: string }): void {
    this.db.transaction(() => {
      if (!this.db.prepare("INSERT OR IGNORE INTO memory_capture_receipts VALUES (?)").run(source.runId).changes) return;
      const fingerprint = this.db.prepare("INSERT OR IGNORE INTO memory_capture_fingerprints VALUES (?, ?)");
      for (const { text, replace } of changes) {
        const previous = replace && this.get(botId, replace.id);
        if (replace && (!previous || previous.version !== replace.version || previous.visibility !== "private" || previous.pinned
          || [previous.createdFrom, previous.updatedFrom].some((origin) => origin.kind !== "agent" || !origin.runId
            || origin.userId !== source.userId || origin.actionId !== null))) continue;
        if (previous && !this.db.get(`
          SELECT 1 FROM runs incoming JOIN runs last ON last.id = ?
          WHERE incoming.id = ? AND incoming.bot_id = ? AND last.bot_id = incoming.bot_id
          AND incoming.rowid > last.rowid
        `, previous.updatedFrom.runId, source.runId, botId)) continue;
        if (!fingerprint.run(botId, captureDigest(text)).changes || this.findMemories(botId, text).length) continue;
        if (previous) {
          this.revise(previous, { text }, source);
          this.db.prepare("DELETE FROM memory_capture_fingerprints WHERE bot_id = ? AND digest = ?")
            .run(botId, captureDigest(previous.text));
        } else {
          this.insert(botId, text, { tags: ["captured"] }, source);
        }
      }
    });
  }

  updateMemory(botId: string, id: string, edit: MemoryEdit, source: MemorySource = manual): Memory | "conflict" | undefined {
    return this.db.transaction(() => {
      const before = this.get(botId, id);
      if (!before) return undefined;
      if (edit.expectedVersion !== undefined && edit.expectedVersion !== before.version) return "conflict";
      return this.revise(before, edit, source);
    });
  }

  private revise(before: Memory, edit: MemoryEdit, source: MemorySource): Memory {
    const text = edit.text ?? before.text;
    const tags = edit.tags ?? before.tags;
    const visibility = edit.visibility ?? before.visibility;
    const pinned = edit.pinned ?? before.pinned;
    if (before.text === text && before.visibility === visibility && before.pinned === pinned
      && JSON.stringify(before.tags) === JSON.stringify(tags)) return before;
    const version = before.version + 1;
    this.db.prepare("UPDATE memories SET text = ?, tags = ?, visibility = ?, pinned = ?, version = ? WHERE id = ? AND bot_id = ?")
      .run(text, JSON.stringify(tags), visibility, Number(pinned), version, before.id, before.botId);
    this.record(before.id, version, "updated", source);
    return this.get(before.botId, before.id)!;
  }

  deleteMemory(botId: string, id: string, source: MemorySource = manual): boolean {
    return this.removeMemory(botId, id, source) === true;
  }

  deleteMemoryIfVersion(botId: string, id: string, expectedVersion: number, source: MemorySource = manual): boolean | "conflict" {
    return this.removeMemory(botId, id, source, expectedVersion);
  }

  private removeMemory(botId: string, id: string, source: MemorySource, expectedVersion?: number): boolean | "conflict" {
    return this.db.transaction(() => {
      if (expectedVersion !== undefined) {
        const current = this.db.get<{ version: number }>(
          "SELECT version FROM memories WHERE bot_id = ? AND id = ? AND deleted_at IS NULL", botId, id);
        if (!current) return false;
        if (current.version !== expectedVersion) return "conflict";
      }
      const row = this.db.get<{ version: number }>(`UPDATE memories SET text = '', tags = '[]', visibility = 'private',
        pinned = 0, deleted_at = ?, version = version + 1 WHERE bot_id = ? AND id = ? AND deleted_at IS NULL RETURNING version`,
        new Date().toISOString(), botId, id);
      if (!row) return false;
      this.record(id, row.version, "deleted", source);
      return true;
    });
  }

  memoryHistory(botId: string, memoryId: string): MemoryRevision[] {
    return this.db.all<Omit<MemoryRevision, "source"> & { source: string }>(`
      SELECT r.version, r.operation, r.at, r.source FROM memory_revisions r JOIN memories m ON m.id = r.memory_id
      WHERE m.bot_id = ? AND r.memory_id = ? ORDER BY r.version`, botId, memoryId)
      .map(({ source, ...row }) => ({ ...row, source: JSON.parse(source) as MemorySource }));
  }

  exportState(): StoredMemory[] {
    return this.db.all<StoredMemoryRow>(`
      SELECT id, bot_id AS botId, text, tags, visibility, pinned, version, deleted_at AS deletedAt
      FROM memories ORDER BY rowid
    `).map(({ tags, pinned, ...entry }) => ({
      ...entry, tags: JSON.parse(tags) as string[], pinned: pinned === 1, revisions: this.memoryHistory(entry.botId, entry.id),
    }));
  }

  importState(records: readonly StoredMemory[]): void {
    this.db.transaction(() => {
      if (this.db.get("SELECT 1 FROM memories LIMIT 1")) {
        if (isDeepStrictEqual(this.exportState(), records)) return;
        throw new Error("The SQLite memory target is not empty");
      }
      const store = this.db.prepare(`
        INSERT INTO memories (id, bot_id, text, tags, visibility, pinned, version, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const journal = this.db.prepare("INSERT INTO memory_revisions (memory_id, version, operation, at, source) VALUES (?, ?, ?, ?, ?)");
      for (const entry of records) {
        if (entry.revisions.length !== entry.version || entry.revisions[0]?.operation !== "created"
          || entry.revisions.some(({ version, operation }, index) => version !== index + 1
            || (index > 0 && operation !== (entry.deletedAt && index === entry.version - 1 ? "deleted" : "updated")))
          || (entry.deletedAt && (entry.version < 2 || entry.text || entry.tags.length || entry.pinned || entry.visibility !== "private"))) {
          throw new Error("Invalid portable memory state");
        }
        store.run(entry.id, entry.botId, entry.text, JSON.stringify(entry.tags), entry.visibility, Number(entry.pinned), entry.version, entry.deletedAt);
        for (const revision of entry.revisions) {
          journal.run(entry.id, revision.version, revision.operation, revision.at, JSON.stringify(revision.source));
        }
      }
    });
  }

  private get(botId: string, id: string): Memory | undefined {
    const row = this.db.get<MemoryRow>(`${select} WHERE m.bot_id = ? AND m.id = ? AND m.deleted_at IS NULL`, botId, id);
    return row && decode(row);
  }

  private insert(botId: string, text: string, settings: MemorySettings, source: MemorySource): Memory {
    const id = randomUUID();
    this.db.prepare("INSERT INTO memories (id, bot_id, text, tags, visibility, pinned) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, botId, text, JSON.stringify(settings.tags ?? []), settings.visibility ?? "private", Number(settings.pinned ?? false));
    this.record(id, 1, "created", source);
    return this.get(botId, id)!;
  }

  private record(id: string, version: number, operation: MemoryRevision["operation"], source: MemorySource): void {
    this.db.prepare("INSERT INTO memory_revisions (memory_id, version, operation, at, source) VALUES (?, ?, ?, ?, ?)")
      .run(id, version, operation, new Date().toISOString(), JSON.stringify(source));
  }
}

// Keep CJK bigrams searchable without loading a tokenizer extension.
export function indexTerms(input: string): string[] {
  const text = input.normalize("NFKC").toLowerCase();
  const words = text.replace(/\p{Script=Han}+/gu, " ").match(/[\p{L}\p{N}]+/gu) ?? [];
  const pairs = Array.from(text.matchAll(/(?=(\p{Script=Han}{2}))/gu), m => m[1]);
  return [...new Set([...words, ...pairs])];
}

export function backfillMemories(db: MemoryDatabase): void {
  while (db.get("SELECT cursor FROM memory_index_progress")) {
    db.transaction(() => {
      const row = db.get<{ last: number | null }>(`SELECT max(id) AS last FROM
        (SELECT rowid AS id FROM memories WHERE rowid > (SELECT cursor FROM memory_index_progress) ORDER BY rowid LIMIT 256)`);
      if (!row?.last) { db.exec("DELETE FROM memory_index_progress"); return; }
      db.prepare(`INSERT OR REPLACE INTO memory_fts(rowid, terms) SELECT rowid, memory_terms(text || ' ' || tags)
        FROM memories WHERE deleted_at IS NULL AND rowid > (SELECT cursor FROM memory_index_progress) AND rowid <= ?`).run(row.last);
      db.prepare("UPDATE memory_index_progress SET cursor = ?").run(row.last);
    });
  }
}

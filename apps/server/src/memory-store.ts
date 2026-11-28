import { randomUUID } from "node:crypto";
import type { Memory, MemoryEdit, MemoryRevision, MemorySettings, MemorySource, MemoryVisibility } from "@hyperbot/contracts";
import type { MemoryStore } from "@hyperbot/core";
import type { Sqlite } from "./database.js";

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

export class SqliteMemories implements MemoryStore {
  constructor(private db: Sqlite) {}

  listMemories(botId: string, limit = 500, visibility?: MemoryVisibility): Memory[] {
    return this.db.all<MemoryRow>(`${select} WHERE m.bot_id = ? AND m.deleted_at IS NULL
      ${visibility ? "AND m.visibility = ?" : ""} ORDER BY m.pinned DESC, m.rowid DESC LIMIT ?`,
      ...(visibility ? [botId, visibility, limit] : [botId, limit])).map(decode);
  }

  findMemories(botId: string, exactTextOrId: string): Memory[] {
    const byId = this.get(botId, exactTextOrId);
    if (byId) return [byId];
    return this.db.all<MemoryRow>(`${select} WHERE m.bot_id = ? AND m.deleted_at IS NULL AND m.text = ? LIMIT 2`,
      botId, exactTextOrId).map(decode);
  }

  addMemory(botId: string, text: string, settings: MemorySettings = {}, source: MemorySource = manual): Memory {
    return this.db.transaction(() => {
      const id = randomUUID();
      this.db.prepare("INSERT INTO memories (id, bot_id, text, tags, visibility, pinned) VALUES (?, ?, ?, ?, ?, ?)")
        .run(id, botId, text, JSON.stringify(settings.tags ?? []), settings.visibility ?? "private", Number(settings.pinned ?? false));
      this.record(id, 1, "created", source);
      return this.get(botId, id)!;
    });
  }

  updateMemory(botId: string, id: string, edit: MemoryEdit, source: MemorySource = manual): Memory | "conflict" | undefined {
    return this.db.transaction(() => {
      const before = this.get(botId, id);
      if (!before) return undefined;
      if (edit.expectedVersion !== undefined && edit.expectedVersion !== before.version) return "conflict";
      const text = edit.text ?? before.text;
      const tags = edit.tags ?? before.tags;
      const visibility = edit.visibility ?? before.visibility;
      const pinned = edit.pinned ?? before.pinned;
      if (before.text === text && before.visibility === visibility && before.pinned === pinned
        && JSON.stringify(before.tags) === JSON.stringify(tags)) return before;
      const version = before.version + 1;
      this.db.prepare("UPDATE memories SET text = ?, tags = ?, visibility = ?, pinned = ?, version = ? WHERE id = ? AND bot_id = ?")
        .run(text, JSON.stringify(tags), visibility, Number(pinned), version, id, botId);
      this.record(id, version, "updated", source);
      return this.get(botId, id)!;
    });
  }

  deleteMemory(botId: string, id: string, source: MemorySource = manual): boolean {
    return this.db.transaction(() => {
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

  private get(botId: string, id: string): Memory | undefined {
    const row = this.db.get<MemoryRow>(`${select} WHERE m.bot_id = ? AND m.id = ? AND m.deleted_at IS NULL`, botId, id);
    return row && decode(row);
  }

  private record(id: string, version: number, operation: MemoryRevision["operation"], source: MemorySource): void {
    this.db.prepare("INSERT INTO memory_revisions (memory_id, version, operation, at, source) VALUES (?, ?, ?, ?, ?)")
      .run(id, version, operation, new Date().toISOString(), JSON.stringify(source));
  }
}

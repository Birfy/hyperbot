import { randomUUID } from "node:crypto";
import type { ArtifactReference, Group, GroupEvent, GroupMember, GroupMessage, MemberKind } from "@hyperbot/contracts";
import type { Sqlite } from "./database.js";

type MessageRow = Omit<GroupMessage, "mentionedBotIds" | "artifacts" | "authorSubjectKind"> & {
  mentionedBotIds: string; attachments: string; authorIsService: number;
};
type EventContent = Pick<Extract<GroupEvent, { type: "group.message.created" }>, "type" | "message">
  | Pick<Extract<GroupEvent, { type: "group.run.state_changed" }>, "type" | "run" | "sourceMessageId">
  | Pick<Extract<GroupEvent, { type: "group.run.output_changed" }>, "type" | "runId" | "change">
  | Pick<Extract<GroupEvent, { type: "group.artifact.published" }>, "type" | "artifact">;
const serviceAuthor = `author_kind = 'user' AND EXISTS (SELECT 1 FROM users
  WHERE id = group_messages.author_id AND principal_kind = 'service')`;
const messageColumns = `id, group_id AS groupId, author_kind AS authorKind, author_id AS authorId,
  author_name AS authorName, source, text, mentions AS mentionedBotIds, at, run_id AS runId, attachments,
  ${serviceAuthor} AS authorIsService`;

export class GroupStore {
  constructor(private db: Sqlite) {}

  create(name: string, ownerId: string): Group {
    return this.db.transaction(() => {
      const group = { id: randomUUID(), name, ownerId };
      this.db.prepare("INSERT INTO groups VALUES (?, ?, ?)").run(group.id, group.name, group.ownerId);
      this.addMember(group.id, "user", ownerId);
      return group;
    });
  }

  list(userId: string): Group[] {
    return this.db.all(`
      SELECT g.id, g.name, g.owner_id AS ownerId FROM groups g JOIN group_members m ON m.group_id = g.id
      WHERE m.kind = 'user' AND m.member_id = ? ORDER BY g.rowid
    `, userId);
  }

  get(id: string): Group | undefined {
    return this.db.get("SELECT id, name, owner_id AS ownerId FROM groups WHERE id = ?", id);
  }

  addMember(groupId: string, kind: MemberKind, id: string): void {
    this.db.prepare("INSERT OR IGNORE INTO group_members VALUES (?, ?, ?)").run(groupId, kind, id);
  }

  removeMember(groupId: string, kind: MemberKind, id: string): boolean {
    return this.db.prepare("DELETE FROM group_members WHERE group_id = ? AND kind = ? AND member_id = ?")
      .run(groupId, kind, id).changes === 1;
  }

  hasMember(groupId: string, kind: MemberKind, id: string): boolean {
    return !!this.db.get("SELECT 1 FROM group_members WHERE group_id = ? AND kind = ? AND member_id = ?", groupId, kind, id);
  }

  botIds(groupId: string): string[] {
    return this.db.all<{ id: string }>("SELECT member_id AS id FROM group_members WHERE group_id = ? AND kind = 'bot' ORDER BY rowid",
      groupId).map(({ id }) => id);
  }

  members(groupId: string): GroupMember[] {
    return this.db.all<Omit<GroupMember, "hasAvatar"> & { hasAvatar: number; isService: number | null }>(`
      SELECT m.kind, m.member_id AS id, COALESCE(u.name, b.name) AS name, b.avatar IS NOT NULL AS hasAvatar,
        u.principal_kind = 'service' AS isService
      FROM group_members m
      LEFT JOIN users u ON m.kind = 'user' AND u.id = m.member_id
      LEFT JOIN bots b ON m.kind = 'bot' AND b.id = m.member_id
      WHERE m.group_id = ? AND (m.kind = 'bot' OR (u.id IS NOT NULL AND u.workspace_removed_at IS NULL)) ORDER BY m.rowid
    `, groupId).map(({ hasAvatar, isService, ...member }) => ({
      ...member, ...(hasAvatar ? { hasAvatar: true } : {}), ...(isService ? { subjectKind: "service" } : {}),
    }));
  }

  messageForKey(groupId: string, userId: string, key: string): GroupMessage | undefined {
    const row = this.db.get<MessageRow>(`
      SELECT ${messageColumns} FROM group_messages WHERE group_id = ? AND author_id = ? AND request_key = ?
    `, groupId, userId, key);
    return row && this.decode(row);
  }

  message(groupId: string, id: string): GroupMessage | undefined {
    const row = this.db.get<MessageRow>(`SELECT ${messageColumns} FROM group_messages WHERE group_id = ? AND id = ?`, groupId, id);
    return row && this.decode(row);
  }

  messages(groupId: string, after?: string): GroupMessage[] | undefined {
    const offset = after && this.db.get<{ cursor: number }>(
      "SELECT rowid AS cursor FROM group_messages WHERE group_id = ? AND id = ?", groupId, after,
    );
    if (after && !offset) return undefined;
    return this.db.all<MessageRow>(`
      SELECT ${messageColumns} FROM group_messages WHERE group_id = ? AND rowid > ? ORDER BY rowid LIMIT 100
    `, groupId, offset ? offset.cursor : 0).map((row) => this.decode(row));
  }

  chatPage(groupId: string, before?: string) {
    const offset = before ? this.db.get<{ cursor: number }>(
      "SELECT rowid AS cursor FROM group_messages WHERE group_id = ? AND id = ?", groupId, before,
    ) : undefined;
    if (before && !offset) return undefined;
    const rows = this.db.all<MessageRow>(`
      SELECT ${messageColumns} FROM group_messages WHERE group_id = ?
      AND (? IS NULL OR rowid < ?) ORDER BY rowid DESC LIMIT 61
    `, groupId, offset?.cursor ?? null, offset?.cursor ?? null);
    const messages = rows.slice(0, 60).reverse().map((row) => this.decode(row));
    const eventCursor = this.db.get<{ cursor: number }>(
      "SELECT COALESCE(MAX(id), 0) AS cursor FROM group_events WHERE group_id = ?", groupId,
    )!.cursor;
    return { messages, eventCursor, before: rows.length > 60 ? messages[0].id : null };
  }

  before(groupId: string, messageId: string): GroupMessage[] {
    return this.db.all<MessageRow>(`
      SELECT ${messageColumns} FROM group_messages WHERE group_id = ? AND text != ''
      AND rowid < (SELECT rowid FROM group_messages WHERE id = ?)
      ORDER BY rowid DESC LIMIT 32
    `, groupId, messageId).map((row) => this.decode(row));
  }

  insert(groupId: string, authorKind: MemberKind, authorId: string, authorName: string, text: string,
         mentionedBotIds: string[], key: string | null, runId: string | null, source: GroupMessage["source"] = "chat",
         artifacts: ArtifactReference[] = []): GroupMessage {
    const row = this.db.get<MessageRow>(`
      INSERT INTO group_messages (id, group_id, author_kind, author_id, author_name, text, mentions, at, request_key, run_id, source, attachments)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      RETURNING ${messageColumns}
    `, randomUUID(), groupId, authorKind, authorId, authorName, text, JSON.stringify(mentionedBotIds), new Date().toISOString(),
    key, runId, source, JSON.stringify(artifacts))!;
    const message = this.decode(row);
    this.addEvent(groupId, { type: "group.message.created", message }, message.at);
    return message;
  }

  addEvent(groupId: string, content: EventContent, at: string): void {
    this.db.prepare("INSERT INTO group_events (group_id, at, data) VALUES (?, ?, ?)").run(groupId, at, JSON.stringify(content));
    this.db.eventChanged(`group:${groupId}`);
  }

  eventsAfter(groupId: string, cursor: number): GroupEvent[] {
    return this.db.all<{ id: number; at: string; data: string }>(
      "SELECT id, at, data FROM group_events WHERE group_id = ? AND id > ? ORDER BY id LIMIT 100", groupId, cursor,
    ).map(({ id, at, data }) => ({ id, at, groupId, ...JSON.parse(data) as EventContent }));
  }

  private decode({ attachments, mentionedBotIds, authorIsService, ...row }: MessageRow): GroupMessage {
    const artifacts = JSON.parse(attachments) as ArtifactReference[];
    return { ...row, mentionedBotIds: JSON.parse(mentionedBotIds) as string[],
      ...(authorIsService ? { authorSubjectKind: "service" } : {}), ...(artifacts.length ? { artifacts } : {}) };
  }
}

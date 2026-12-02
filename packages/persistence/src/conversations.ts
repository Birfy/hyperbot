import { randomUUID } from "node:crypto";
import type { ArtifactReference, Conversation, ConversationDetails, ConversationMember, Group, GroupRouteDecision, MemberKind,
  Message, MessageEvent, MessageQuote } from "@hyperbot/contracts";
import type { Sqlite } from "./database.js";

type MessageRow = Omit<Message, "mentionedBotIds" | "artifacts" | "authorSubjectKind" | "replyTo" | "routing"> & {
  mentionedBotIds: string; attachments: string; authorIsService: number; quote: string | null; routeDecision: string | null;
};
type MessageInput = Pick<Message, "conversationId" | "authorKind" | "authorId" | "authorName" | "text">
  & { mentionedBotIds?: string[]; key?: string | null; runId?: string | null;
    source?: Message["source"]; artifacts?: ArtifactReference[]; replyToMessageId?: string; routing?: GroupRouteDecision };

const messageColumns = `id, conversation_id AS conversationId, author_kind AS authorKind, author_id AS authorId,
  author_name AS authorName, source, text, mentions AS mentionedBotIds, at, run_id AS runId, attachments, group_route AS routeDecision,
  author_kind = 'user' AND EXISTS (SELECT 1 FROM users
    WHERE id = messages.author_id AND principal_kind = 'service') AS authorIsService,
  (SELECT json_object('messageId', q.id, 'authorName', q.author_name, 'text', substr(q.text, 1, 480))
    FROM messages q WHERE q.id = messages.reply_to_id AND q.conversation_id = messages.conversation_id
      AND q.sequence < messages.sequence) AS quote`;

function decode({ attachments, mentionedBotIds, authorIsService, quote, routeDecision, ...row }: MessageRow): Message {
  const artifacts = JSON.parse(attachments) as ArtifactReference[];
  return { ...row, mentionedBotIds: JSON.parse(mentionedBotIds) as string[],
    ...(authorIsService ? { authorSubjectKind: "service" } : {}), ...(artifacts.length ? { artifacts } : {}),
    ...(quote ? { replyTo: JSON.parse(quote) as MessageQuote } : {}),
    ...(routeDecision ? { routing: JSON.parse(routeDecision) as GroupRouteDecision } : {}) };
}

const privateConversations = `SELECT id, bot_id AS botId FROM conversations WHERE kind = 'private' AND bot_id = ?
  AND owner_id = ? AND (application_id IS NULL OR application_id = ?) ORDER BY rowid DESC`;

export class ConversationStore {
  constructor(private db: Sqlite) {}

  createPrivate(botId: string, ownerId: string, applicationId: string | null, key?: string, reuseExisting = false): Conversation {
    return this.db.transaction(() => {
      const scope = applicationId ?? "";
      if (key !== undefined) {
        const existing = this.db.get<{ id: string }>(`SELECT conversation_id AS id FROM conversation_creation_requests
          WHERE owner_id = ? AND bot_id = ? AND application_scope = ? AND request_key = ?`, ownerId, botId, scope, key);
        if (existing) return { id: existing.id, botId };
      }
      const existing = reuseExisting
        ? this.db.get<Conversation>(`${privateConversations} LIMIT 1`, botId, ownerId, applicationId) : undefined;
      const id = existing?.id ?? randomUUID();
      if (!existing) {
        this.db.prepare(`INSERT INTO conversations (id, kind, bot_id, owner_id, application_id, workspace_id)
          VALUES (?, 'private', ?, ?, ?, (SELECT workspace_id FROM users WHERE id = ?))`)
          .run(id, botId, ownerId, applicationId, ownerId);
        this.addMember(id, "user", ownerId, "owner");
        this.addMember(id, "bot", botId);
      }
      if (key !== undefined) {
        this.db.prepare(`INSERT INTO conversation_creation_requests (owner_id, bot_id, application_scope, request_key, conversation_id)
          VALUES (?, ?, ?, ?, ?)`).run(ownerId, botId, scope, key, id);
      }
      return { id, botId };
    });
  }

  createGroup(name: string, ownerId: string): Group {
    return this.db.transaction(() => {
      const id = randomUUID();
      this.db.prepare(`INSERT INTO conversations (id, kind, name, owner_id, workspace_id)
        VALUES (?, 'group', ?, ?, (SELECT workspace_id FROM users WHERE id = ?))`).run(id, name, ownerId, ownerId);
      // Established automation and delivery foreign keys still use the group ID.
      this.db.prepare("INSERT INTO groups (id) VALUES (?)").run(id);
      this.addMember(id, "user", ownerId, "owner");
      return { id, name, ownerId };
    });
  }

  get(id: string): ConversationDetails | undefined {
    const record = this.db.get<{ id: string; kind: ConversationDetails["kind"]; ownerId: string; workspaceId: string;
      name: string | null; botId: string | null }>(`SELECT id, kind, owner_id AS ownerId, workspace_id AS workspaceId,
      name, bot_id AS botId FROM conversations WHERE id = ?`, id);
    if (!record) return undefined;
    const { kind, name, botId, ...shared } = record;
    return kind === "group" ? { ...shared, kind, name: name! } : { ...shared, kind, botId: botId! };
  }

  getPrivate(id: string, userId: string, applicationId: string | null): Conversation | undefined {
    return this.db.get(`SELECT id, bot_id AS botId FROM conversations WHERE id = ? AND kind = 'private'
      AND owner_id = ? AND (application_id IS NULL OR application_id = ?)`, id, userId, applicationId);
  }

  listPrivate(botId: string, userId: string, applicationId: string | null): Conversation[] {
    return this.db.all(privateConversations, botId, userId, applicationId);
  }

  privatePreviews(ids: string[], userId: string, applicationId: string | null, ownedBotsOnly = false): Map<string, string | null> {
    if (!ids.length) return new Map();
    const rows = this.db.all<{ id: string; preview: string | null }>(`
      SELECT c.id, (
        SELECT substr(m.text, 1, 96) FROM messages m
        WHERE m.conversation_id = c.id AND m.author_kind = 'user' AND m.source = 'chat' AND trim(m.text) <> ''
        ORDER BY m.sequence LIMIT 1
      ) AS preview FROM conversations c
      WHERE c.id IN (SELECT value FROM json_each(?)) AND c.kind = 'private' AND c.owner_id = ?
        AND (c.application_id IS NULL OR c.application_id = ?)
        AND (? = 0 OR EXISTS (SELECT 1 FROM bots b WHERE b.id = c.bot_id AND b.owner_id = c.owner_id))
    `, JSON.stringify(ids), userId, applicationId, Number(ownedBotsOnly));
    return new Map(rows.map(({ id, preview }) => [id, preview?.replace(/\s+/gu, " ").trim() || null]));
  }

  listGroups(userId: string): Group[] {
    return this.db.all(`SELECT c.id, c.name, c.owner_id AS ownerId FROM conversations c
      JOIN conversation_members m ON m.conversation_id = c.id
      WHERE c.kind = 'group' AND m.kind = 'user' AND m.member_id = ? AND m.left_at IS NULL ORDER BY c.rowid`, userId);
  }

  addMember(conversationId: string, kind: MemberKind, id: string, role: ConversationMember["role"] = "member"): boolean {
    return this.db.prepare(`INSERT INTO conversation_members (conversation_id, kind, member_id, role, joined_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT (conversation_id, kind, member_id) DO UPDATE SET
      joined_at = excluded.joined_at, left_at = NULL WHERE conversation_members.left_at IS NOT NULL`)
      .run(conversationId, kind, id, role, new Date().toISOString()).changes === 1;
  }

  removeMember(conversationId: string, kind: MemberKind, id: string): boolean {
    return this.db.prepare(`UPDATE conversation_members SET left_at = ?
      WHERE conversation_id = ? AND kind = ? AND member_id = ? AND left_at IS NULL`)
      .run(new Date().toISOString(), conversationId, kind, id).changes === 1;
  }

  hasMember(conversationId: string, kind: MemberKind, id: string): boolean {
    return !!this.db.get(`SELECT 1 FROM conversation_members
      WHERE conversation_id = ? AND kind = ? AND member_id = ? AND left_at IS NULL`, conversationId, kind, id);
  }

  botIds(conversationId: string): string[] {
    return this.db.all<{ id: string }>(`SELECT member_id AS id FROM conversation_members
      WHERE conversation_id = ? AND kind = 'bot' AND left_at IS NULL ORDER BY joined_at, rowid`, conversationId).map(({ id }) => id);
  }

  members(conversationId: string): ConversationMember[] {
    return this.db.all<Omit<ConversationMember, "hasAvatar"> & { hasAvatar: number; isService: number | null }>(`
      SELECT m.kind, m.member_id AS id, COALESCE(u.name, b.name) AS name, b.avatar IS NOT NULL AS hasAvatar,
        u.principal_kind = 'service' AS isService, m.role, m.joined_at AS joinedAt
      FROM conversation_members m
      LEFT JOIN users u ON m.kind = 'user' AND u.id = m.member_id
      LEFT JOIN bots b ON m.kind = 'bot' AND b.id = m.member_id
      WHERE m.conversation_id = ? AND m.left_at IS NULL
        AND (m.kind = 'bot' OR (u.id IS NOT NULL AND u.workspace_removed_at IS NULL)) ORDER BY m.joined_at, m.rowid
    `, conversationId).map(({ hasAvatar, isService, ...member }) => ({
      ...member, ...(hasAvatar ? { hasAvatar: true } : {}), ...(isService ? { subjectKind: "service" } : {}),
    }));
  }

  insert({ conversationId, authorKind, authorId, authorName, text, mentionedBotIds = [], key = null, runId = null,
    source = "chat", artifacts = [], replyToMessageId, routing }: MessageInput): Message {
    const row = this.db.get<MessageRow>(`
      INSERT INTO messages (id, conversation_id, author_kind, author_id, author_name, text, mentions, at, request_key, run_id, source, attachments, reply_to_id, group_route)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${messageColumns}
    `, randomUUID(), conversationId, authorKind, authorId, authorName, text, JSON.stringify(mentionedBotIds), new Date().toISOString(),
    key, runId, source, JSON.stringify(artifacts), replyToMessageId ?? null, routing ? JSON.stringify(routing) : null)!;
    this.db.eventChanged(`messages:${conversationId}`);
    return decode(row);
  }

  messageForKey(conversationId: string, userId: string, key: string): Message | undefined {
    const row = this.db.get<MessageRow>(`SELECT ${messageColumns} FROM messages
      WHERE conversation_id = ? AND author_id = ? AND request_key = ?`, conversationId, userId, key);
    return row && decode(row);
  }

  message(conversationId: string, id: string): Message | undefined {
    const row = this.db.get<MessageRow>(`SELECT ${messageColumns} FROM messages WHERE conversation_id = ? AND id = ?`, conversationId, id);
    return row && decode(row);
  }

  lastMessage(conversationId: string): Message | undefined {
    const row = this.db.get<MessageRow>(`SELECT ${messageColumns} FROM messages
      WHERE conversation_id = ? ORDER BY sequence DESC LIMIT 1`, conversationId);
    return row && decode(row);
  }

  replyForRun(conversationId: string, runId: string): Message | undefined {
    const row = this.db.get<MessageRow>(`SELECT ${messageColumns} FROM messages
      WHERE conversation_id = ? AND run_id = ?`, conversationId, runId);
    return row && decode(row);
  }

  quotedMessage(conversationId: string, sourceId: string): MessageQuote | undefined {
    return this.db.get<MessageQuote>(`SELECT q.id AS messageId, q.author_name AS authorName, substr(q.text, 1, 4000) AS text
      FROM messages m JOIN messages q ON q.id = m.reply_to_id AND q.conversation_id = m.conversation_id AND q.sequence < m.sequence
      WHERE m.id = ? AND m.conversation_id = ?`, sourceId, conversationId);
  }

  messages(conversationId: string, after?: string): Message[] | undefined {
    const cursor = after ? this.cursor(conversationId, after) : 0;
    if (cursor === undefined) return undefined;
    return this.db.all<MessageRow>(`SELECT ${messageColumns} FROM messages WHERE conversation_id = ?
      AND sequence > ? ORDER BY sequence LIMIT 100`, conversationId, cursor).map(decode);
  }

  page(conversationId: string, before?: string) {
    const cursor = before ? this.cursor(conversationId, before) : null;
    if (cursor === undefined) return undefined;
    const rows = this.db.all<MessageRow & { sequence: number }>(`
      SELECT ${messageColumns}, sequence FROM messages WHERE conversation_id = ?
      AND (? IS NULL OR sequence < ?) ORDER BY sequence DESC LIMIT 61
    `, conversationId, cursor, cursor);
    const messages = rows.slice(0, 60).reverse().map(({ sequence: _, ...row }) => decode(row));
    const eventCursor = cursor === null ? rows[0]?.sequence ?? 0 : this.latest(conversationId);
    return { messages, eventCursor, before: rows.length > 60 ? messages[0].id : null };
  }

  before(conversationId: string, messageId: string): Message[] {
    return this.db.all<MessageRow>(`
      SELECT ${messageColumns} FROM messages WHERE conversation_id = ? AND text != ''
      AND sequence < (SELECT sequence FROM messages WHERE id = ? AND conversation_id = ?)
      ORDER BY sequence DESC LIMIT 32
    `, conversationId, messageId, conversationId).map(decode);
  }

  eventsAfter(conversationId: string, cursor: number): MessageEvent[] {
    return this.db.all<MessageRow & { sequence: number }>(`SELECT ${messageColumns}, sequence FROM messages
      WHERE conversation_id = ? AND sequence > ? ORDER BY sequence LIMIT 100`, conversationId, cursor)
      .map(({ sequence, ...row }) => ({ id: sequence, at: row.at, conversationId, type: "conversation.message.created", message: decode(row) }));
  }

  private cursor(conversationId: string, messageId: string): number | undefined {
    return this.db.get<{ cursor: number }>(`SELECT sequence AS cursor FROM messages WHERE conversation_id = ? AND id = ?`,
      conversationId, messageId)?.cursor;
  }

  private latest(conversationId: string): number {
    return this.db.get<{ cursor: number }>("SELECT COALESCE(MAX(sequence), 0) AS cursor FROM messages WHERE conversation_id = ?", conversationId)!.cursor;
  }
}

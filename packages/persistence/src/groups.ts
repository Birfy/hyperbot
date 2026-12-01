import type { ArtifactReference, Group, GroupDeliveryEvent, GroupEvent, GroupMember, GroupMembershipEvent, GroupMessage, GroupRouteDecision, MemberKind, Message } from "@hyperbot/contracts";
import type { ConversationStore } from "./conversations.js";
import type { Sqlite } from "./database.js";

type EventContent = Pick<Extract<GroupEvent, { type: "group.message.created" }>, "type" | "message">
  | Pick<Extract<GroupEvent, { type: "group.run.state_changed" }>, "type" | "run" | "sourceMessageId">
  | Pick<Extract<GroupEvent, { type: "group.run.output_changed" }>, "type" | "runId" | "attempt" | "change">
  | Pick<Extract<GroupEvent, { type: "group.artifact.published" }>, "type" | "artifact">
  | Pick<GroupMembershipEvent, "type">
  | Pick<GroupDeliveryEvent, "type" | "runId" | "delivery">;

function groupMessage({ conversationId, ...message }: Message): GroupMessage {
  return { ...message, groupId: conversationId };
}

export function conversationMessage({ groupId, ...message }: GroupMessage): Message {
  return { ...message, conversationId: groupId };
}

export class GroupStore {
  constructor(private db: Sqlite, private conversations: Pick<ConversationStore, keyof ConversationStore>) {}

  create(name: string, ownerId: string): Group {
    return this.conversations.createGroup(name, ownerId);
  }

  list(userId: string): Group[] {
    return this.conversations.listGroups(userId);
  }

  get(id: string): Group | undefined {
    const group = this.conversations.get(id);
    return group?.kind === "group" ? { id: group.id, name: group.name, ownerId: group.ownerId } : undefined;
  }

  addMember(groupId: string, kind: MemberKind, id: string): void {
    this.db.transaction(() => {
      if (this.conversations.addMember(groupId, kind, id)) this.membersChanged(groupId);
    });
  }

  removeMember(groupId: string, kind: MemberKind, id: string): boolean {
    if (!this.conversations.removeMember(groupId, kind, id)) return false;
    this.membersChanged(groupId);
    return true;
  }

  private membersChanged(groupId: string): void {
    this.addEvent(groupId, { type: "group.members.changed" }, new Date().toISOString());
  }

  hasMember(groupId: string, kind: MemberKind, id: string): boolean {
    return this.get(groupId) !== undefined && this.conversations.hasMember(groupId, kind, id);
  }

  botIds(groupId: string): string[] {
    return this.conversations.botIds(groupId);
  }

  recentBot(groupId: string): string | undefined {
    return this.db.get<{ id: string }>(`
      SELECT m.author_id AS id FROM messages m JOIN conversation_members member
        ON member.conversation_id = m.conversation_id AND member.kind = 'bot'
        AND member.member_id = m.author_id AND member.left_at IS NULL
      WHERE m.conversation_id = ? AND m.author_kind = 'bot' ORDER BY m.sequence DESC LIMIT 1
    `, groupId)?.id;
  }

  members(groupId: string): GroupMember[] {
    return this.conversations.members(groupId).map(({ role: _role, joinedAt: _joinedAt, ...member }) => member);
  }

  messageForKey(groupId: string, userId: string, key: string): GroupMessage | undefined {
    const message = this.conversations.messageForKey(groupId, userId, key);
    return message && groupMessage(message);
  }

  message(groupId: string, id: string): GroupMessage | undefined {
    const message = this.conversations.message(groupId, id);
    return message && groupMessage(message);
  }

  replyForRun(groupId: string, runId: string): GroupMessage | undefined {
    const message = this.conversations.replyForRun(groupId, runId);
    return message && groupMessage(message);
  }

  messages(groupId: string, after?: string): GroupMessage[] | undefined {
    return this.conversations.messages(groupId, after)?.map(groupMessage);
  }

  chatPage(groupId: string, before?: string) {
    // Later commits may already be in the page and must also remain eligible for SSE replay.
    const eventCursor = this.db.get<{ cursor: number }>(
      "SELECT COALESCE(MAX(id), 0) AS cursor FROM group_events WHERE group_id = ?", groupId,
    )!.cursor;
    const page = this.conversations.page(groupId, before);
    if (!page) return undefined;
    return { ...page, messages: page.messages.map(groupMessage), eventCursor };
  }

  before(groupId: string, messageId: string): GroupMessage[] {
    return this.conversations.before(groupId, messageId).map(groupMessage);
  }

  insert(groupId: string, authorKind: MemberKind, authorId: string, authorName: string, text: string,
         mentionedBotIds: string[], key: string | null, runId: string | null, source: GroupMessage["source"] = "chat",
         artifacts: ArtifactReference[] = [], replyToMessageId?: string, routing?: GroupRouteDecision): GroupMessage {
    const message = groupMessage(this.conversations.insert({ conversationId: groupId, authorKind, authorId, authorName,
      text, mentionedBotIds, key, runId, source, artifacts, replyToMessageId, routing }));
    this.addEvent(groupId, { type: "group.message.created", message }, message.at);
    return message;
  }

  addEvent(groupId: string, content: EventContent, at: string): void {
    this.db.prepare("INSERT INTO group_events (group_id, at, data) VALUES (?, ?, ?)").run(groupId, at, JSON.stringify(content));
    this.db.eventChanged(`group:${groupId}`);
  }

  eventsAfter(groupId: string, cursor: number, includeMembers = false, deliveryOwner?: string):
  (GroupEvent | GroupMembershipEvent | GroupDeliveryEvent)[] {
    return this.db.all<{ id: number; at: string; data: string }>(
      `SELECT id, at, data FROM group_events WHERE group_id = ? AND id > ?
       AND (? OR json_extract(data, '$.type') <> 'group.members.changed')
       AND (json_extract(data, '$.type') <> 'group.run.delivery_changed' OR EXISTS (
         SELECT 1 FROM runs WHERE id = json_extract(group_events.data, '$.runId')
           AND group_id = group_events.group_id AND owner_id = ?
       )) ORDER BY id LIMIT 100`,
      groupId, cursor, Number(includeMembers), deliveryOwner ?? null,
    ).map(({ id, at, data }) => ({ id, at, groupId, ...JSON.parse(data) as EventContent }));
  }
}

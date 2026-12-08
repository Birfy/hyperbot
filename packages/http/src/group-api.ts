import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { hostExecutionInputLimit, type MemberKind } from "@hyperbot/contracts";
import type { Principal } from "@hyperbot/persistence/access";
import { serveEvents } from "./events.js";
import { sendBotAvatar } from "./bot-api.js";
import { steerMessage } from "./steering-api.js";
import { field, issue, requestKey, value } from "./http.js";
import type { RuntimeStore } from "@hyperbot/persistence";
import type { ToolPause } from "@hyperbot/persistence/tool-store";
import { featureUnavailable } from "./features.js";
import { conversationMessage } from "@hyperbot/persistence/groups";

export function isConversationResourceId(id: unknown): id is string {
  return typeof id === "string" && /^[a-zA-Z0-9-]{1,64}$/.test(id);
}

export function readArtifactIds(input: unknown): string[] | undefined {
  const ids = input ?? [];
  if (!Array.isArray(ids) || ids.length > 8 || !ids.every(isConversationResourceId)) return undefined;
  return [...new Set(ids)].sort();
}

export function attachmentMessageInput(body: unknown, files: readonly string[]): string | undefined {
  const input = value(body, "input");
  if (files.length && typeof input === "string" && input.length <= hostExecutionInputLimit && !input.trim()) {
    return "Please review the attached files.";
  }
  return field(body, "input", hostExecutionInputLimit);
}

function isKind(kind: string): kind is MemberKind {
  return kind === "user" || kind === "bot";
}

export function registerGroupApi(app: FastifyInstance, store: RuntimeStore, wake: () => void,
                                 authorize: (request: FastifyRequest) => Principal | undefined,
                                 stop: (id: string, pause?: ToolPause) => void,
                                 canSteer?: Parameters<typeof steerMessage>[1]) {
  const { groups } = store;

  function canRead(id: string, { principal }: FastifyRequest): boolean {
    return principal.scopes.includes("groups") && groups.hasMember(id, "user", principal.userId);
  }

  function isOwner(id: string, request: FastifyRequest): boolean {
    return canRead(id, request) && groups.get(id)?.ownerId === request.principal.userId;
  }

  app.get("/v1/groups", async (request, reply) => {
    if (!request.principal.scopes.includes("groups")) return issue(reply, 403, "scope_required");
    return groups.list(request.principal.userId);
  });
  app.post("/v1/groups", async (request, reply) => {
    if (!request.principal.scopes.includes("groups")) return issue(reply, 403, "scope_required");
    const name = field(request.body, "name", 100);
    if (!name) return issue(reply, 400, "invalid_group");
    return reply.code(201).send(groups.create(name, request.principal.userId));
  });
  app.get<{ Params: { id: string } }>("/v1/groups/:id/members", async (request, reply) => {
    const { id } = request.params;
    if (!canRead(id, request)) return issue(reply, 404, "group_not_found");
    return groups.members(id);
  });
  app.get<{ Params: { id: string; botId: string } }>("/v1/groups/:id/bots/:botId/avatar", async (request, reply) => {
    const { id, botId } = request.params;
    if (!canRead(id, request) || !groups.hasMember(id, "bot", botId)) return issue(reply, 404, "bot_avatar_not_found");
    return sendBotAvatar(reply, store.botAvatar(botId));
  });
  type MemberParams = { id: string; kind: string; memberId: string };
  app.put<{ Params: MemberParams }>("/v1/groups/:id/members/:kind/:memberId", async (request, reply) => {
    const { id, kind, memberId } = request.params;
    if (!isOwner(id, request)) return issue(reply, 404, "group_not_found");
    if (!isKind(kind)) return issue(reply, 400, "invalid_member_kind");
    const workspace = store.access.workspaceOf(request.principal.userId);
    const exists = kind === "bot" ? store.ownsBot(memberId, request.principal.userId)
      : workspace && store.access.workspaceOf(memberId) === workspace;
    if (!exists) return issue(reply, 404, "member_not_found");
    groups.addMember(id, kind, memberId);
    return reply.code(204).send();
  });
  app.delete<{ Params: MemberParams }>("/v1/groups/:id/members/:kind/:memberId", async (request, reply) => {
    const { id, kind, memberId } = request.params;
    if (!isOwner(id, request)) return issue(reply, 404, "group_not_found");
    if (!isKind(kind)) return issue(reply, 400, "invalid_member_kind");
    if (kind === "user" && memberId === request.principal.userId) return issue(reply, 409, "cannot_remove_group_owner");
    const runs = store.removeGroupMember(id, kind, memberId);
    if (!runs) return issue(reply, 404, "member_not_found");
    for (const { runId, pause } of runs) stop(runId, pause);
    return reply.code(204).send();
  });
  app.get<{ Params: { id: string }; Querystring: { after?: unknown } }>("/v1/groups/:id/messages", async (request, reply) => {
    const { id } = request.params;
    if (!canRead(id, request)) return issue(reply, 404, "group_not_found");
    const after = request.query.after;
    if (after !== undefined && !isConversationResourceId(after)) return issue(reply, 400, "invalid_message_cursor");
    return groups.messages(id, after) ?? issue(reply, 400, "invalid_message_cursor");
  });
  app.get<{ Params: { id: string } }>("/v1/groups/:id/artifacts", async (request, reply) => {
    const { id } = request.params;
    return canRead(id, request) ? store.tools.groupArtifacts(id) : issue(reply, 404, "group_not_found");
  });
  app.get<{ Params: { id: string }; Querystring: { before?: unknown; pendingDeliveries?: string } }>("/v1/groups/:id/chat", async (request, reply) => {
    const { id } = request.params;
    if (!canRead(id, request)) return issue(reply, 404, "group_not_found");
    const before = request.query.before;
    if (before !== undefined && !isConversationResourceId(before)) return issue(reply, 400, "invalid_message_cursor");
    return store.groupChatPage(id, before, request.query.pendingDeliveries === "1" ? request.principal : undefined)
      ?? issue(reply, 400, "invalid_message_cursor");
  });
  app.get<{ Params: { id: string; runId: string } }>("/v1/groups/:id/runs/:runId/context", async (request, reply) => {
    const { id, runId } = request.params;
    if (!canRead(id, request)) return issue(reply, 404, "group_not_found");
    if (!isConversationResourceId(runId)) return issue(reply, 404, "run_not_found");
    return store.groupRunContext(id, runId, request.principal) ?? issue(reply, 404, "run_not_found");
  });
  app.get<{ Params: { id: string }; Querystring: { include?: string; deliveries?: string } }>("/v1/groups/:id/events", async (request, reply) => {
    const { id } = request.params;
    if (!canRead(id, request)) return issue(reply, 404, "group_not_found");
    const userId = request.principal.userId;
    const deliveryOwner = request.query.deliveries === "1" ? userId : undefined;
    return serveEvents(reply, request.headers["last-event-id"], { updates: store.eventUpdates, topic: `group:${id}` }, () => {
      const principal = authorize(request);
      return principal?.userId === userId && principal.scopes.includes("groups") && groups.hasMember(id, "user", userId);
    }, (cursor) => ({ events: groups.eventsAfter(id, cursor, request.query.include === "members", deliveryOwner) }));
  });
  app.post<{ Params: { id: string } }>("/v1/groups/:id/messages", async (request, reply) => {
    const { id } = request.params;
    if (!canRead(id, request)) return issue(reply, 404, "group_not_found");
    return submitGroupMessage(store, wake, id, request, reply, false, canSteer);
  });
}

export function submitGroupMessage(store: RuntimeStore, wake: () => void, id: string,
                                   request: FastifyRequest, reply: FastifyReply, canonical = false,
                                   canSteer?: Parameters<typeof steerMessage>[1]) {
  const key = request.headers["idempotency-key"];
  if (!requestKey(key)) return issue(reply, 400, "invalid_message_or_idempotency_key");
  const files = readArtifactIds(value(request.body, "artifactIds"));
  if (!files) return issue(reply, 400, "invalid_artifact_references");
  const input = attachmentMessageInput(request.body, files);
  if (!input) return issue(reply, 400, "invalid_message_or_idempotency_key");
  const mentions = value(request.body, "mentionedBotIds") ?? [];
  if (!Array.isArray(mentions) || mentions.length > 8 || !mentions.every(isConversationResourceId)) {
    return issue(reply, 400, "invalid_mentions");
  }
  const mentionedBotIds = [...new Set(mentions)].sort();
  const handoff = value(request.body, "handoffBotId");
  if (handoff !== undefined && (!isConversationResourceId(handoff) || mentionedBotIds.length !== 1 || handoff === mentionedBotIds[0])) {
    return issue(reply, 400, "invalid_handoff");
  }
  if (handoff && !store.features.enabled("bot-handoff")) return featureUnavailable(reply, "bot-handoff");
  const quote = value(request.body, "replyToMessageId");
  if (quote !== undefined && !isConversationResourceId(quote)) return issue(reply, 400, "invalid_message_reference");
  const steerIfActive = value(request.body, "steerIfActive");
  if (steerIfActive !== undefined && typeof steerIfActive !== "boolean") return issue(reply, 400, "invalid_request");
  if (steerIfActive && canSteer && !handoff && !quote && files.length === 0) {
    const steered = steerMessage(store, canSteer, request, reply, id, key, input, true, mentionedBotIds, canonical);
    if (steered) return steered;
  }
  const result = store.postGroup(id, input, mentionedBotIds, handoff ?? null, key, request.principal, files, quote);
  if ("error" in result && result.error === "group_routing_unavailable") return issue(reply, 503, result.error);
  if ("error" in result && result.error === "handoff_policy_denied") return issue(reply, 403, result.error);
  if ("error" in result) return issue(reply, result.error === "idempotency_conflict" ? 409 : 404, result.error);
  wake();
  const { message, runs } = result.dispatch;
  return reply.code(result.created ? 201 : 200).send(canonical ? { message: conversationMessage(message), runs } : result.dispatch);
}

import type { FastifyInstance, FastifyRequest } from "fastify";
import type { MemorySettings, MemorySource } from "@hyperbot/contracts";
import type { MemoryStore } from "@hyperbot/core";
import { field, issue, value } from "./http.js";
import type { Store } from "./store.js";

function settings(body: unknown): MemorySettings | undefined {
  const visibility = value(body, "visibility");
  const pinned = value(body, "pinned");
  const tags = value(body, "tags");
  if (visibility !== undefined && visibility !== "private" && visibility !== "shared") return undefined;
  if (pinned !== undefined && typeof pinned !== "boolean") return undefined;
  if (tags !== undefined && (!Array.isArray(tags) || tags.length > 8
    || tags.some((tag) => typeof tag !== "string" || !tag.trim() || tag.length > 40))) return undefined;
  return {
    ...(visibility === undefined ? {} : { visibility }),
    ...(pinned === undefined ? {} : { pinned }),
    ...(tags === undefined ? {} : { tags: [...new Set((tags as string[]).map((tag) => tag.trim()))] }),
  };
}

export function registerMemoryApi(app: FastifyInstance, store: Store, memories: MemoryStore): void {
  type BotParams = { id: string };
  type EntryParams = BotParams & { memoryId: string };
  const owner = ({ principal }: FastifyRequest, botId: string) =>
    principal.scopes.includes("bots") && store.ownsBot(botId, principal.userId);
  function provenance(request: FastifyRequest, botId: string): MemorySource | undefined {
    const { body, principal } = request;
    const runId = field(body, "sourceRunId", 64);
    if (value(body, "sourceRunId") !== undefined) {
      const run = runId && store.visibleRun(runId, principal);
      if (!run || run.botId !== botId || !run.conversationId || run.groupId || !store.isRunOwner(run.id, principal.userId)) return undefined;
    }
    return { kind: "manual", userId: principal.userId, runId: runId ?? null, actionId: null };
  }

  app.get<{ Params: BotParams }>("/v1/bots/:id/memories", async (request, reply) =>
    owner(request, request.params.id) ? memories.listMemories(request.params.id) : issue(reply, 404, "bot_not_found"));

  app.post<{ Params: BotParams }>("/v1/bots/:id/memories", async (request, reply) => {
    const { params: { id }, body } = request;
    if (!owner(request, id)) return issue(reply, 404, "bot_not_found");
    const text = field(body, "text", 1_000);
    const options = settings(body);
    const source = provenance(request, id);
    if (!text || !options || !source) return issue(reply, 400, "invalid_memory");
    return reply.code(201).send(memories.addMemory(id, text, options, source));
  });

  app.patch<{ Params: EntryParams }>("/v1/bots/:id/memories/:memoryId", async (request, reply) => {
    const { params: { id, memoryId }, body } = request;
    if (!owner(request, id)) return issue(reply, 404, "bot_not_found");
    const text = field(body, "text", 1_000);
    const options = settings(body);
    const source = provenance(request, id);
    const version = value(body, "expectedVersion");
    if (!options || !source || (value(body, "text") !== undefined && !text)
      || (version !== undefined && (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1))
      || (!text && Object.keys(options).length === 0)) return issue(reply, 400, "invalid_memory");
    const edited = memories.updateMemory(id, memoryId, { ...options, ...(text ? { text } : {}),
      ...(version === undefined ? {} : { expectedVersion: version }) }, source);
    if (edited === "conflict") return issue(reply, 409, "memory_version_conflict");
    return edited ?? issue(reply, 404, "memory_not_found");
  });

  app.delete<{ Params: EntryParams }>("/v1/bots/:id/memories/:memoryId", async (request, reply) => {
    const { params: { id, memoryId }, principal } = request;
    if (!owner(request, id)) return issue(reply, 404, "bot_not_found");
    if (!memories.deleteMemory(id, memoryId, { kind: "manual", userId: principal.userId, runId: null, actionId: null })) {
      return issue(reply, 404, "memory_not_found");
    }
    return reply.code(204).send();
  });

  app.get<{ Params: EntryParams }>("/v1/bots/:id/memories/:memoryId/history", async (request, reply) => {
    const { params: { id, memoryId } } = request;
    if (!owner(request, id)) return issue(reply, 404, "bot_not_found");
    const history = memories.memoryHistory(id, memoryId);
    return history.length ? history : issue(reply, 404, "memory_not_found");
  });
}

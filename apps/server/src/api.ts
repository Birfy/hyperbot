import { timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import Fastify, { type FastifyReply } from "fastify";
import { isTerminal } from "@hyperbot/contracts";
import type { AgentRuntime, ContextCompressor, MemoryRetriever, MemoryStore } from "@hyperbot/core";
import { Queue } from "./runtime.js";
import { Store } from "./store.js";

interface Options {
  store: Store;
  runtime: AgentRuntime;
  compressor: ContextCompressor;
  memories: MemoryStore;
  retriever: MemoryRetriever;
  token: string;
}

function field(body: unknown, name: string, max: number): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const value: unknown = Reflect.get(body, name);
  return typeof value === "string" && value.trim() && value.length <= max ? value.trim() : undefined;
}

function issue(reply: FastifyReply, status: number, code: string) {
  return reply.code(status).send({ error: code });
}

export function createApi({ store, runtime, compressor, memories, retriever, token }: Options) {
  const app = Fastify({ bodyLimit: 65_536, logger: { level: "warn" }, forceCloseConnections: true });
  const queue = new Queue(store, runtime, compressor, memories, retriever, (error) => {
    app.log.error({ kind: error instanceof Error ? error.name : "UnknownError" }, "Job execution failed");
  });
  const expected = Buffer.from(`Bearer ${token}`);
  app.addHook("onRequest", async (request, reply) => {
    const provided = Buffer.from(request.headers.authorization ?? "");
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      reply.header("WWW-Authenticate", "Bearer");
      return issue(reply, 401, "unauthorized");
    }
    reply.header("Cache-Control", "no-store");
  });
  app.addHook("onReady", async () => {
    store.interruptStaleRuns();
    queue.wake();
  });
  app.addHook("onClose", async () => {
    await queue.stop();
    store.close();
  });

  app.get("/v1/capabilities", async () => ({
    apiVersion: 1, execution: "openjiuwen", features: ["direct-runs", "private-conversations", "bot-memory", "run-events"],
  }));
  app.get("/v1/bots", async () => store.listBots());
  app.post("/v1/bots", async (request, reply) => {
    const name = field(request.body, "name", 100);
    const instructions = field(request.body, "instructions", 4_000);
    if (!name || !instructions) return issue(reply, 400, "invalid_bot");
    return reply.code(201).send(store.createBot(name, instructions));
  });
  app.post("/v1/conversations", async (request, reply) => {
    const botId = field(request.body, "botId", 64);
    if (!botId || !store.getBot(botId)) return issue(reply, 404, "bot_not_found");
    return reply.code(201).send(store.createConversation(botId));
  });
  app.get<{ Params: { id: string } }>("/v1/conversations/:id/runs", async (request, reply) => {
    if (!store.getConversation(request.params.id)) return issue(reply, 404, "conversation_not_found");
    return store.listRuns(request.params.id);
  });

  function submit(reply: FastifyReply, botId: string, conversationId: string | null, input: unknown, key: unknown) {
    if (typeof key !== "string" || !/^[\x21-\x7e]{1,128}$/.test(key) || typeof input !== "string") {
      return issue(reply, 400, "invalid_run_or_idempotency_key");
    }
    const accepted = store.enqueue(botId, conversationId, input, key);
    if (!accepted) return issue(reply, 409, "idempotency_conflict");
    queue.wake();
    return reply.code(accepted.created ? 202 : 200).send(accepted.run);
  }

  app.post("/v1/runs", async (request, reply) => {
    const botId = field(request.body, "botId", 64);
    if (!botId || !store.getBot(botId)) return issue(reply, 404, "bot_not_found");
    return submit(reply, botId, null, field(request.body, "input", 12_000), request.headers["idempotency-key"]);
  });
  app.post<{ Params: { id: string } }>("/v1/conversations/:id/messages", async (request, reply) => {
    const conversation = store.getConversation(request.params.id);
    if (!conversation) return issue(reply, 404, "conversation_not_found");
    return submit(reply, conversation.botId, conversation.id,
      field(request.body, "input", 12_000), request.headers["idempotency-key"]);
  });
  app.get<{ Params: { id: string } }>("/v1/runs/:id", async (request, reply) => {
    return store.getRun(request.params.id) ?? issue(reply, 404, "run_not_found");
  });
  app.get<{ Params: { id: string } }>("/v1/runs/:id/events", async (request, reply) => {
    const { id } = request.params;
    if (!store.getRun(id)) return issue(reply, 404, "run_not_found");
    const header = request.headers["last-event-id"] ?? "0";
    const cursor = Number(header);
    if (!/^\d+$/.test(String(header)) || !Number.isSafeInteger(cursor)) {
      return issue(reply, 400, "invalid_event_cursor");
    }
    const abort = new AbortController();
    reply.raw.once("close", () => abort.abort());
    reply.type("text/event-stream; charset=utf-8").header("X-Accel-Buffering", "no");
    return reply.send(Readable.from(streamEvents(store, id, cursor, abort.signal)));
  });

  app.get<{ Params: { id: string } }>("/v1/bots/:id/memories", async (request, reply) => {
    const { id } = request.params;
    if (!store.getBot(id)) return issue(reply, 404, "bot_not_found");
    return memories.listMemories(id);
  });
  app.post<{ Params: { id: string } }>("/v1/bots/:id/memories", async (request, reply) => {
    const { id } = request.params;
    if (!store.getBot(id)) return issue(reply, 404, "bot_not_found");
    const text = field(request.body, "text", 1_000);
    if (!text) return issue(reply, 400, "invalid_memory");
    return reply.code(201).send(memories.addMemory(id, text));
  });
  app.delete<{ Params: { id: string; memoryId: string } }>("/v1/bots/:id/memories/:memoryId", async (request, reply) => {
    const { id, memoryId } = request.params;
    if (!memories.deleteMemory(id, memoryId)) return issue(reply, 404, "memory_not_found");
    return reply.code(204).send();
  });

  return app;
}

async function* streamEvents(store: Store, id: string, cursor: number, signal: AbortSignal) {
  const deadline = Date.now() + 25_000;
  yield ": connected\n\n";
  while (!signal.aborted) {
    const events = store.eventsAfter(id, cursor);
    const terminal = isTerminal(store.getRun(id)!.state);
    for (const event of events) {
      cursor = event.id;
      yield `id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`;
      if (isTerminal(event.state)) return;
    }
    // Exhausting replay with a terminal cursor also closes the feed.
    if (terminal || Date.now() >= deadline) return;
    try {
      await sleep(120, undefined, { signal });
    } catch (error) {
      if (signal.aborted) return;
      throw error;
    }
  }
}

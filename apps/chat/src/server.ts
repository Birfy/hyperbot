import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import type { ActionResolution, ComputerInput, ConnectionGrantSpec, GroupEvent, MemberKind, RunEvent,
  ScheduleSpec, WebhookSpec } from "@hyperbot/contracts";
import { HyperbotClient, HyperbotHttpError } from "@hyperbot/sdk";

type Options = { baseUrl: string; credential: string; accessKey: string };
type Id = { Params: { id: string } };
type WithBody<Body> = Id & { Body: Body };
type Cursor = Id & { Querystring: { cursor?: string } };
type Key = { key: string };
const maxAge = 12 * 60 * 60;
const cookie = "hyperbot_chat_session";
const digest = (value: string) => createHash("sha256").update(value).digest();
const validKey = (key: unknown): key is string => typeof key === "string" && /^[\x21-\x7e]{1,128}$/.test(key);
const resourceId = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9-]{1,64}$/.test(value);
const memberKind = (value: unknown): value is MemberKind => value === "user" || value === "bot";

export function createChatApp({ baseUrl, credential, accessKey }: Options) {
  const app = Fastify({ bodyLimit: 65_536, forceCloseConnections: true });
  const client = new HyperbotClient(baseUrl, credential);
  const signingKey = randomBytes(32);
  const expectedAccess = digest(accessKey);
  const sign = (value: string) => createHmac("sha256", signingKey).update(value).digest("base64url");

  function session(request: FastifyRequest): boolean {
    const raw = request.headers.cookie?.split("; ").find((entry) => entry.startsWith(cookie + "="))?.slice(cookie.length + 1);
    const [expires, signature] = raw?.split(".") ?? [];
    if (!expires || !signature || Number(expires) <= Date.now()) return false;
    return timingSafeEqual(digest(sign(expires)), digest(signature));
  }

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HyperbotHttpError) return reply.code(error.status).send({ error: error.code });
    const status: unknown = error instanceof Error && "statusCode" in error ? error.statusCode : undefined;
    if (typeof status === "number" && status >= 400 && status < 500) return reply.code(status).send({ error: "invalid_request" });
    return reply.code(502).send({ error: "hyperbot_unavailable" });
  });

  app.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff")
      .header("Referrer-Policy", "no-referrer").header("Cross-Origin-Resource-Policy", "same-origin")
      .header("Content-Security-Policy",
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    const expected = `127.0.0.1:${request.raw.socket.localPort}`;
    if (request.headers.host !== expected) return reply.code(403).send({ error: "local_address_required" });
    if (request.method !== "GET" && request.method !== "HEAD" && request.headers.origin !== `http://${expected}`) {
      return reply.code(403).send({ error: "same_origin_required" });
    }
    if (request.url.startsWith("/api/") && request.url !== "/api/sign-in" && !session(request)) {
      return reply.code(401).send({ error: "sign_in_required" });
    }
  });
  app.addHook("preHandler", async ({ params }, reply) => {
    if (params && typeof params === "object" && Object.entries(params).some(([key, value]) =>
      key === "kind" ? !memberKind(value) : !resourceId(value))) {
      return reply.code(400).send({ error: "invalid_request" });
    }
  });

  app.post<{ Body: { key?: string } }>("/api/sign-in", async ({ body }, reply) => {
    if (typeof body?.key !== "string" || !timingSafeEqual(digest(body.key), expectedAccess)) {
      return reply.code(401).send({ error: "invalid_access_key" });
    }
    const expires = String(Date.now() + maxAge * 1000);
    return reply.header("Set-Cookie", `${cookie}=${expires}.${sign(expires)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`)
      .code(204).send();
  });
  app.post("/api/sign-out", async (_request, reply) => reply
    .header("Set-Cookie", `${cookie}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`).code(204).send());

  const assets = {
    "/": ["../public/index.html", "text/html; charset=utf-8"],
    "/chat.css": ["../public/chat.css", "text/css; charset=utf-8"],
    "/main.js": ["./ui/main.js", "text/javascript; charset=utf-8"],
    "/view.js": ["./ui/view.js", "text/javascript; charset=utf-8"],
    "/desktop.js": ["./ui/desktop.js", "text/javascript; charset=utf-8"],
    "/settings.js": ["./ui/settings.js", "text/javascript; charset=utf-8"],
  };
  for (const [path, [file, type]] of Object.entries(assets)) {
    app.get(path, async (_request, reply) => reply.type(type).send(await readFile(new URL(file, import.meta.url))));
  }

  app.get("/api/overview", async () => {
    const [user, { features }] = await Promise.all([client.currentUser(), client.capabilities()]);
    const [bots, groups] = await Promise.all([
      features.includes("direct-runs") ? client.listBots() : [],
      features.includes("group-chat") ? client.listGroups() : [],
    ]);
    return { user, features, bots, groups };
  });
  app.post<{ Body: { name: string; instructions: string } }>("/api/bots", ({ body }) => client.createBot(body.name, body.instructions));
  app.get<Id>("/api/bots/:id/conversations", ({ params }) => client.listConversations(params.id));
  app.post<Id>("/api/bots/:id/conversations", ({ params }) => client.createConversation(params.id));
  app.get<Id>("/api/bots/:id/tools", ({ params }) => client.listBotTools(params.id));
  app.put<WithBody<{ name: string; enabled: boolean }>>("/api/bots/:id/tools", async ({ params, body }, reply) => {
    await client.setBotTool(params.id, body.name, body.enabled);
    return reply.code(204).send();
  });
  app.get<Id>("/api/bots/:id/memories", ({ params }) => client.listMemories(params.id));
  app.post<WithBody<{ text: string }>>("/api/bots/:id/memories", ({ params, body }) => client.addMemory(params.id, body.text));
  app.delete<{ Params: { id: string; memoryId: string } }>("/api/bots/:id/memories/:memoryId", async ({ params }, reply) => {
    await client.deleteMemory(params.id, params.memoryId);
    return reply.code(204).send();
  });
  app.get<Id>("/api/conversations/:id/runs", ({ params }) => client.listRuns(params.id));
  app.post<WithBody<Key & { input: string }>>("/api/conversations/:id/messages", (request, reply) =>
    validKey(request.body.key) ? client.sendMessage(request.params.id, request.body.input, request.body.key)
      : reply.code(400).send({ error: "invalid_message_key" }));
  app.get<Cursor>("/api/conversations/:id/events", (request, reply) =>
    stream(request, reply, (cursor, signal) => client.conversationEvents(request.params.id, cursor, signal)));

  app.post<{ Body: { name: string } }>("/api/groups", ({ body }) => client.createGroup(body.name));
  app.get<Id>("/api/groups/:id/members", ({ params }) => client.listGroupMembers(params.id));
  app.post<WithBody<{ kind: MemberKind; memberId: string }>>("/api/groups/:id/members", async ({ params, body }, reply) => {
    if (!memberKind(body?.kind) || !resourceId(body?.memberId)) return reply.code(400).send({ error: "invalid_request" });
    await client.addGroupMember(params.id, body.kind, body.memberId);
    return reply.code(204).send();
  });
  app.delete<{ Params: { id: string; kind: MemberKind; memberId: string } }>("/api/groups/:id/members/:kind/:memberId",
    async ({ params }, reply) => {
      await client.removeGroupMember(params.id, params.kind, params.memberId);
      return reply.code(204).send();
    });
  app.get<Id & { Querystring: { before?: string } }>("/api/groups/:id/chat", ({ params, query }) => client.groupChat(params.id, query.before));
  app.post<WithBody<Key & { input: string; mentionedBotIds?: string[]; handoffBotId?: string }>>("/api/groups/:id/messages",
    ({ params, body: { key, ...message } }, reply) => validKey(key) ? client.postGroupMessage(params.id, message, key)
      : reply.code(400).send({ error: "invalid_message_key" }));
  app.get<Cursor>("/api/groups/:id/events", (request, reply) =>
    stream(request, reply, (cursor, signal) => client.groupEvents(request.params.id, cursor, signal)));

  app.get<Id>("/api/runs/:id", ({ params }) => client.getRun(params.id));
  app.post<Id>("/api/runs/:id/cancel", ({ params }) => client.cancelRun(params.id));
  app.get<Id>("/api/runs/:id/artifacts", ({ params }) => client.listArtifacts(params.id));
  app.get<{ Querystring: { runId?: string } }>("/api/actions", ({ query }) => client.listActions(query.runId));
  app.post<WithBody<ActionResolution>>("/api/actions/:id", ({ params, body }) => client.resolveAction(params.id, body));
  app.post<Id>("/api/artifacts/:id/publish", ({ params }) => client.publishArtifact(params.id));
  app.get<Id>("/api/artifacts/:id/download", async ({ params }, reply) => bytes(reply, await client.downloadArtifact(params.id)));
  app.get<Id>("/api/bots/:id/computer", ({ params }) => client.botComputer(params.id));
  app.get<Id>("/api/bots/:id/computer/frame", async ({ params }, reply) => bytes(reply, await client.computerFrame(params.id)));
  app.post<Id>("/api/bots/:id/computer/wake", ({ params }) => client.wakeComputer(params.id));
  app.post<Id>("/api/bots/:id/computer/sleep", ({ params }) => client.sleepComputer(params.id));
  app.post<WithBody<{ runId?: string; actionId?: string }>>("/api/bots/:id/computer/lease", ({ params, body }) =>
    client.takeOverComputer(params.id, body));
  app.post<WithBody<{ token: string; input: ComputerInput }>>("/api/bots/:id/computer/input", async ({ params, body }, reply) => {
    await client.sendComputerInput(params.id, body.token, body.input);
    return reply.code(204).send();
  });
  app.delete<WithBody<{ token: string }>>("/api/bots/:id/computer/lease", async ({ params, body }, reply) => {
    await client.returnComputer(params.id, body.token);
    return reply.code(204).send();
  });

  app.get("/api/schedules", () => client.listSchedules());
  app.post<{ Body: ScheduleSpec }>("/api/schedules", ({ body }) => client.createSchedule(body));
  app.get<Id>("/api/schedules/:id/history", ({ params }) => client.scheduleHistory(params.id));
  app.put<WithBody<{ enabled: boolean }>>("/api/schedules/:id", ({ params, body }) => client.setScheduleEnabled(params.id, body.enabled));
  app.post<WithBody<Key>>("/api/schedules/:id/run", ({ params, body }) => client.runScheduleNow(params.id, body.key));
  app.get("/api/webhooks", () => client.listWebhooks());
  app.post<{ Body: WebhookSpec }>("/api/webhooks", ({ body }) => client.createWebhook(body));
  app.delete<Id>("/api/webhooks/:id", async ({ params }, reply) => {
    await client.disableWebhook(params.id);
    return reply.code(204).send();
  });
  app.get("/api/connectors", () => client.connectorToolkits());
  app.get("/api/connections", () => client.listConnections());
  app.post<{ Body: { toolkit: string } }>("/api/connections", ({ body }) => client.connectToolkit(body.toolkit));
  app.get<Id>("/api/connections/:id/grants", ({ params }) => client.listConnectionGrants(params.id));
  app.post<WithBody<ConnectionGrantSpec>>("/api/connections/:id/grants", ({ params, body }) => client.grantConnection(params.id, body));
  app.delete<{ Params: { id: string; grantId: string } }>("/api/connections/:id/grants/:grantId", async ({ params }, reply) => {
    await client.removeConnectionGrant(params.id, params.grantId);
    return reply.code(204).send();
  });
  app.delete<Id>("/api/connections/:id", async ({ params }, reply) => {
    await client.revokeConnection(params.id);
    return reply.code(204).send();
  });
  return app;
}

async function bytes(reply: FastifyReply, response: Response) {
  reply.type(response.headers.get("content-type") ?? "application/octet-stream");
  const disposition = response.headers.get("content-disposition");
  if (disposition) reply.header("Content-Disposition", disposition);
  return reply.send(Buffer.from(await response.arrayBuffer()));
}

function stream(request: FastifyRequest<Cursor>, reply: FastifyReply,
                events: (cursor: number, signal: AbortSignal) => AsyncGenerator<GroupEvent | RunEvent>) {
  const cursor = Number(request.headers["last-event-id"] || request.query.cursor || 0);
  if (!Number.isSafeInteger(cursor) || cursor < 0) return reply.code(400).send({ error: "invalid_cursor" });
  const controller = new AbortController();
  reply.raw.once("close", () => controller.abort());
  async function* frames() {
    yield "retry: 900\n\n";
    try {
      for await (const event of events(cursor, controller.signal)) yield `id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`;
    } catch (error) {
      if (!controller.signal.aborted && error instanceof HyperbotHttpError && (error.status === 401 || error.status === 404)) {
        yield "event: unavailable\ndata: {}\n\n";
      }
    }
  }
  return reply.type("text/event-stream; charset=utf-8").header("X-Accel-Buffering", "no").send(Readable.from(frames()));
}

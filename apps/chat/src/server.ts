import type { BotEdit, ConnectionGrantSpec, ConnectorTriggerSpec, GroupMessageInput, MemberKind, MemoryEdit, MemorySettings, ScheduleSpec, UsageQuery, WebhookSpec } from "@hyperbot/contracts";
import { bytes, mountActions, mountAssets, mountDesktop, mountPrivateConversations, memberKind, openLocalApp, resourceId, stream, validKey,
  type Cursor, type Id, type Key, type LocalApp, type LocalAppOptions, type WithBody } from "@hyperbot/local-app";

export function createChatApp(options: LocalAppOptions): LocalApp {
  const { app } = openLocalApp(options, "hyperbot_chat_session");
  mountAssets(app, {
    "/": [new URL("../public/index.html", import.meta.url), "text/html; charset=utf-8"],
    "/chat.css": [new URL("../public/chat.css", import.meta.url), "text/css; charset=utf-8"],
    "/hyperbot-icon.png": [new URL("../public/hyperbot-icon.png", import.meta.url), "image/png"],
    "/main.js": [new URL("./ui/main.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/panel-tabs.js": [new URL("./ui/panel-tabs.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/steering.js": [new URL("./ui/steering.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/gmail.js": [new URL("./ui/gmail.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/settings.js": [new URL("./ui/settings.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/automation-settings.js": [new URL("./ui/automation-settings.js", import.meta.url), "text/javascript; charset=utf-8"],
  });

  app.get<{ Querystring: UsageQuery }>("/api/usage", ({ query, localClient }) => localClient.usage(query));

  app.get("/api/overview", async ({ localClient: client }) => {
    const [user, { features }] = await Promise.all([client.currentUser(), client.capabilities()]);
    const [bots, groups] = await Promise.all([
      features.includes("direct-runs") ? client.listBots() : [],
      features.includes("group-chat") ? client.listGroups() : [],
    ]);
    return { user, features, bots, groups };
  });
  app.post<{ Body: { name: string; instructions: string; key?: string } }>("/api/bots", ({ body, localClient: client }, reply) => {
    if (body.key !== undefined && !validKey(body.key)) return reply.code(400).send({ error: "invalid_idempotency_key" });
    return client.createBot(body.name, body.instructions, { idempotencyKey: body.key });
  });
  app.get<Id>("/api/bots/:id", ({ params, localClient: client }) => client.getBot(params.id));
  app.get("/api/models", ({ localClient: client }) => client.listModels());
  app.patch<WithBody<BotEdit>>("/api/bots/:id", { bodyLimit: 90_000 }, ({ params, body, localClient: client }) => client.updateBot(params.id, body));
  app.get<Id>("/api/bots/:id/avatar", async ({ params, localClient: client }, reply) => bytes(reply, await client.botAvatar(params.id)));
  mountPrivateConversations(app);
  app.get<Id>("/api/bots/:id/tools", ({ params, localClient: client }) => client.listBotTools(params.id));
  app.put<WithBody<{ name: string; enabled: boolean }>>("/api/bots/:id/tools", async ({ params, body, localClient: client }, reply) => {
    await client.setBotTool(params.id, body.name, body.enabled);
    return reply.code(204).send();
  });
  app.get<Id>("/api/bots/:id/memory-capture", ({ params, localClient: client }) => client.memoryCapture(params.id));
  app.put<WithBody<{ enabled: boolean }>>("/api/bots/:id/memory-capture", ({ params, body, localClient: client }) =>
    client.setMemoryCapture(params.id, body.enabled));
  app.get<Id>("/api/bots/:id/memories", ({ params, localClient: client }) => client.listMemories(params.id));
  app.get<{ Params: { id: string; memoryId: string } }>("/api/bots/:id/memories/:memoryId/history",
    ({ params, localClient: client }) => client.memoryHistory(params.id, params.memoryId));
  app.post<WithBody<MemorySettings & { text: string }>>("/api/bots/:id/memories", ({ params, body, localClient: client }) =>
    client.addMemory(params.id, body.text, body));
  app.patch<{ Params: { id: string; memoryId: string }; Body: MemoryEdit }>("/api/bots/:id/memories/:memoryId",
    ({ params, body, localClient: client }) => client.updateMemory(params.id, params.memoryId, body));
  app.delete<{ Params: { id: string; memoryId: string }; Querystring: { expectedVersion?: string } }>(
    "/api/bots/:id/memories/:memoryId", async ({ params, query, localClient: client }, reply) => {
      const expected = query.expectedVersion;
      if (expected !== undefined && (typeof expected !== "string" || !/^\d+$/.test(expected))) {
        return reply.code(400).send({ error: "invalid_memory" });
      }
      await client.deleteMemory(params.id, params.memoryId, expected === undefined ? undefined : Number(expected));
      return reply.code(204).send();
    });
  app.get<Id & { Querystring: { includeEventCursor?: string } }>("/api/conversations/:id/runs",
    ({ params, query, localClient: client }) => query.includeEventCursor === "1"
      ? client.conversationRunSnapshot(params.id) : client.listRuns(params.id));
  app.get<Id & { Querystring: { before?: string } }>("/api/conversations/:id/chat",
    ({ params, query, localClient: client }) => client.conversationChat(params.id, query.before));
  app.post<WithBody<Key & GroupMessageInput>>("/api/conversations/:id/dispatch",
    ({ params, body: { key, ...message }, localClient: client }, reply) => validKey(key) ? client.postMessage(params.id, message, key)
      : reply.code(400).send({ error: "invalid_message_key" }));
  app.post<WithBody<Key & { input: string }>>("/api/conversations/:id/messages", (request, reply) =>
    validKey(request.body.key) ? request.localClient.sendMessage(request.params.id, request.body.input, request.body.key)
      : reply.code(400).send({ error: "invalid_message_key" }));
  app.get<Cursor>("/api/conversations/:id/events", (request, reply) =>
    stream(request, reply, (cursor, signal) => request.localClient.conversationEvents(request.params.id, cursor, signal)));

  app.post<{ Body: { name: string } }>("/api/groups", ({ body, localClient: client }) => client.createGroup(body.name));
  app.get<Id>("/api/groups/:id/members", ({ params, localClient: client }) => client.listGroupMembers(params.id));
  app.get<{ Params: { id: string; botId: string } }>("/api/groups/:id/bots/:botId/avatar",
    async ({ params, localClient: client }, reply) => bytes(reply, await client.botAvatar(params.botId, params.id)));
  app.post<WithBody<{ kind: MemberKind; memberId: string }>>("/api/groups/:id/members", async ({ params, body, localClient: client }, reply) => {
    if (!memberKind(body?.kind) || !resourceId(body?.memberId)) return reply.code(400).send({ error: "invalid_request" });
    await client.addGroupMember(params.id, body.kind, body.memberId);
    return reply.code(204).send();
  });
  app.delete<{ Params: { id: string; kind: MemberKind; memberId: string } }>("/api/groups/:id/members/:kind/:memberId",
    async ({ params, localClient: client }, reply) => {
      await client.removeGroupMember(params.id, params.kind, params.memberId);
      return reply.code(204).send();
    });
  app.get<Id & { Querystring: { before?: string } }>("/api/groups/:id/chat", ({ params, query, localClient: client }) =>
    client.groupChat(params.id, query.before, { includePendingDeliveries: true }));
  app.get<{ Params: { id: string; runId: string } }>("/api/groups/:id/runs/:runId/context",
    ({ params, localClient: client }) => client.groupRunContext(params.id, params.runId));
  app.get<Id>("/api/groups/:id/artifacts", ({ params, localClient: client }) => client.listGroupArtifacts(params.id));
  app.post<WithBody<Key & GroupMessageInput>>("/api/groups/:id/messages",
    ({ params, body: { key, ...message }, localClient: client }, reply) => validKey(key) ? client.postGroupMessage(params.id, message, key)
      : reply.code(400).send({ error: "invalid_message_key" }));
  app.get<Cursor>("/api/groups/:id/events", (request, reply) =>
    stream(request, reply, (cursor, signal) => request.localClient.groupEvents(request.params.id, cursor, signal, { includeMembers: true, includeDeliveries: true })));

  mountActions(app);
  mountDesktop(app);

  app.get<Id>("/api/bots/:id/automation-destinations", ({ params, localClient: client }) => client.automationDestinations(params.id));
  app.get("/api/schedules", ({ localClient: client }) => client.listSchedules({ includeLatest: true }));
  app.post<{ Body: ScheduleSpec & { key?: string } }>("/api/schedules", ({ body: { key, ...spec }, localClient: client }, reply) => {
    if (key !== undefined && !validKey(key)) return reply.code(400).send({ error: "invalid_idempotency_key" });
    return client.createSchedule(spec, key);
  });
  app.get<Id>("/api/schedules/:id/history", ({ params, localClient: client }) => client.scheduleHistory(params.id));
  app.put<WithBody<{ enabled: boolean }>>("/api/schedules/:id", ({ params, body, localClient: client }) => client.setScheduleEnabled(params.id, body.enabled));
  app.post<WithBody<Key>>("/api/schedules/:id/run", ({ params, body, localClient: client }) => client.runScheduleNow(params.id, body.key));
  app.get("/api/webhooks", ({ localClient: client }) => client.listWebhooks({ includeLatest: true }));
  app.post<{ Body: WebhookSpec & { key?: string } }>("/api/webhooks", ({ body: { key, ...spec }, localClient: client }, reply) => {
    if (key !== undefined && !validKey(key)) return reply.code(400).send({ error: "invalid_idempotency_key" });
    return client.createWebhook(spec, key);
  });
  app.get<Id>("/api/webhooks/:id/history", ({ params, localClient: client }) => client.webhookHistory(params.id));
  app.post<WithBody<Key & { replacement: string }>>("/api/webhooks/:id/rotate-secret",
    async ({ params, body, localClient: client }, reply) => {
      if (body !== undefined && (!validKey(body?.key) || typeof body.replacement !== "string")) {
        return reply.code(400).send({ error: "invalid_webhook_rotation" });
      }
      return { secret: await client.rotateWebhookSecret(params.id, body && { idempotencyKey: body.key, replacement: body.replacement }) };
    });
  app.delete<Id>("/api/webhooks/:id", async ({ params, localClient: client }, reply) => {
    await client.disableWebhook(params.id);
    return reply.code(204).send();
  });
  app.get<{ Querystring: { fresh?: string } }>("/api/connectors",
    ({ localClient: client, query }) => client.connectorToolkits({ fresh: query.fresh === "1" }));
  app.get("/api/connector-triggers", ({ localClient: client }) => client.listConnectorTriggers({ includeLatest: true }));
  app.post<{ Body: ConnectorTriggerSpec & { key?: string } }>("/api/connector-triggers", ({ body: { key, ...spec }, localClient: client }, reply) => {
    if (key !== undefined && !validKey(key)) return reply.code(400).send({ error: "invalid_idempotency_key" });
    return client.createConnectorTrigger(spec, key);
  });
  app.get<Id>("/api/connector-triggers/:id/history", ({ params, localClient: client }) => client.connectorTriggerHistory(params.id));
  app.delete<Id>("/api/connector-triggers/:id", async ({ params, localClient: client }, reply) => {
    await client.disableConnectorTrigger(params.id);
    return reply.code(204).send();
  });
  app.get("/api/connections", ({ localClient: client }) => client.listConnections());
  app.post<{ Body: { toolkit: string } }>("/api/connections", ({ body, localClient: client }) => client.connectToolkit(body.toolkit));
  app.get<Id>("/api/connections/link/:id", ({ params, localClient: client }) => client.connectionLinkStatus(params.id));
  app.get<Id>("/api/connections/:id/grants", ({ params, localClient: client }) => client.listConnectionGrants(params.id));
  app.get<Id>("/api/connections/:id/tools", ({ params, localClient: client }) => client.listConnectionTools(params.id));
  app.post<WithBody<ConnectionGrantSpec>>("/api/connections/:id/grants", ({ params, body, localClient: client }) => client.grantConnection(params.id, body));
  app.delete<{ Params: { id: string; grantId: string } }>("/api/connections/:id/grants/:grantId", async ({ params, localClient: client }, reply) => {
    await client.removeConnectionGrant(params.id, params.grantId);
    return reply.code(204).send();
  });
  app.delete<Id>("/api/connections/:id", async ({ params, localClient: client }, reply) => {
    await client.revokeConnection(params.id);
    return reply.code(204).send();
  });
  return app;
}

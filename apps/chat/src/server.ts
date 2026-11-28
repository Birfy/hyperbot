import type { BotEdit, ConnectionGrantSpec, ConnectorTriggerSpec, GroupMessageInput, MemberKind, MemoryEdit, MemorySettings, ScheduleSpec, WebhookSpec } from "@hyperbot/contracts";
import { bytes, mountActions, mountAssets, mountDesktop, memberKind, openLocalApp, resourceId, stream, validKey,
  type Cursor, type Id, type Key, type LocalApp, type LocalAppOptions, type WithBody } from "@hyperbot/local-app";

export function createChatApp(options: LocalAppOptions): LocalApp {
  const { app, client } = openLocalApp(options, "hyperbot_chat_session");
  mountAssets(app, {
    "/": [new URL("../public/index.html", import.meta.url), "text/html; charset=utf-8"],
    "/chat.css": [new URL("../public/chat.css", import.meta.url), "text/css; charset=utf-8"],
    "/main.js": [new URL("./ui/main.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/settings.js": [new URL("./ui/settings.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/automation-settings.js": [new URL("./ui/automation-settings.js", import.meta.url), "text/javascript; charset=utf-8"],
  });

  app.get("/api/overview", async () => {
    const [user, { features }] = await Promise.all([client.currentUser(), client.capabilities()]);
    const [bots, groups] = await Promise.all([
      features.includes("direct-runs") ? client.listBots() : [],
      features.includes("group-chat") ? client.listGroups() : [],
    ]);
    return { user, features, bots, groups };
  });
  app.post<{ Body: { name: string; instructions: string } }>("/api/bots", ({ body }) => client.createBot(body.name, body.instructions));
  app.get<Id>("/api/bots/:id", ({ params }) => client.getBot(params.id));
  app.patch<WithBody<BotEdit>>("/api/bots/:id", { bodyLimit: 90_000 }, ({ params, body }) => client.updateBot(params.id, body));
  app.get<Id>("/api/bots/:id/avatar", async ({ params }, reply) => bytes(reply, await client.botAvatar(params.id)));
  app.get<Id>("/api/bots/:id/conversations", ({ params }) => client.listConversations(params.id));
  app.post<Id>("/api/bots/:id/conversations", ({ params }) => client.createConversation(params.id));
  app.get<Id>("/api/bots/:id/tools", ({ params }) => client.listBotTools(params.id));
  app.put<WithBody<{ name: string; enabled: boolean }>>("/api/bots/:id/tools", async ({ params, body }, reply) => {
    await client.setBotTool(params.id, body.name, body.enabled);
    return reply.code(204).send();
  });
  app.get<Id>("/api/bots/:id/memories", ({ params }) => client.listMemories(params.id));
  app.post<WithBody<MemorySettings & { text: string }>>("/api/bots/:id/memories", ({ params, body }) =>
    client.addMemory(params.id, body.text, body));
  app.patch<{ Params: { id: string; memoryId: string }; Body: MemoryEdit }>("/api/bots/:id/memories/:memoryId",
    ({ params, body }) => client.updateMemory(params.id, params.memoryId, body));
  app.delete<{ Params: { id: string; memoryId: string } }>("/api/bots/:id/memories/:memoryId", async ({ params }, reply) => {
    await client.deleteMemory(params.id, params.memoryId);
    return reply.code(204).send();
  });
  app.get<Id>("/api/conversations/:id/runs", ({ params }) => client.listRuns(params.id));
  app.get<Id & { Querystring: { before?: string } }>("/api/conversations/:id/chat",
    ({ params, query }) => client.conversationChat(params.id, query.before));
  app.post<WithBody<Key & GroupMessageInput>>("/api/conversations/:id/dispatch",
    ({ params, body: { key, ...message } }, reply) => validKey(key) ? client.postMessage(params.id, message, key)
      : reply.code(400).send({ error: "invalid_message_key" }));
  app.post<WithBody<Key & { input: string }>>("/api/conversations/:id/messages", (request, reply) =>
    validKey(request.body.key) ? client.sendMessage(request.params.id, request.body.input, request.body.key)
      : reply.code(400).send({ error: "invalid_message_key" }));
  app.get<Cursor>("/api/conversations/:id/events", (request, reply) =>
    stream(request, reply, (cursor, signal) => client.conversationEvents(request.params.id, cursor, signal)));

  app.post<{ Body: { name: string } }>("/api/groups", ({ body }) => client.createGroup(body.name));
  app.get<Id>("/api/groups/:id/members", ({ params }) => client.listGroupMembers(params.id));
  app.get<{ Params: { id: string; botId: string } }>("/api/groups/:id/bots/:botId/avatar",
    async ({ params }, reply) => bytes(reply, await client.botAvatar(params.botId, params.id)));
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
  app.get<Id>("/api/groups/:id/artifacts", ({ params }) => client.listGroupArtifacts(params.id));
  app.post<WithBody<Key & GroupMessageInput>>("/api/groups/:id/messages",
    ({ params, body: { key, ...message } }, reply) => validKey(key) ? client.postGroupMessage(params.id, message, key)
      : reply.code(400).send({ error: "invalid_message_key" }));
  app.get<Cursor>("/api/groups/:id/events", (request, reply) =>
    stream(request, reply, (cursor, signal) => client.groupEvents(request.params.id, cursor, signal)));

  mountActions(app, client);
  mountDesktop(app, client);

  app.get("/api/schedules", () => client.listSchedules());
  app.post<{ Body: ScheduleSpec }>("/api/schedules", ({ body }) => client.createSchedule(body));
  app.get<Id>("/api/schedules/:id/history", ({ params }) => client.scheduleHistory(params.id));
  app.put<WithBody<{ enabled: boolean }>>("/api/schedules/:id", ({ params, body }) => client.setScheduleEnabled(params.id, body.enabled));
  app.post<WithBody<Key>>("/api/schedules/:id/run", ({ params, body }) => client.runScheduleNow(params.id, body.key));
  app.get("/api/webhooks", () => client.listWebhooks());
  app.post<{ Body: WebhookSpec }>("/api/webhooks", ({ body }) => client.createWebhook(body));
  app.get<Id>("/api/webhooks/:id/history", ({ params }) => client.webhookHistory(params.id));
  app.post<Id>("/api/webhooks/:id/rotate-secret", async ({ params }) => ({ secret: await client.rotateWebhookSecret(params.id) }));
  app.delete<Id>("/api/webhooks/:id", async ({ params }, reply) => {
    await client.disableWebhook(params.id);
    return reply.code(204).send();
  });
  app.get("/api/connectors", () => client.connectorToolkits());
  app.get("/api/connector-triggers", () => client.listConnectorTriggers());
  app.post<{ Body: ConnectorTriggerSpec }>("/api/connector-triggers", ({ body }) => client.createConnectorTrigger(body));
  app.get<Id>("/api/connector-triggers/:id/history", ({ params }) => client.connectorTriggerHistory(params.id));
  app.delete<Id>("/api/connector-triggers/:id", async ({ params }, reply) => {
    await client.disableConnectorTrigger(params.id);
    return reply.code(204).send();
  });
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

import type { RunOptions, RunState } from "@hyperbot/contracts";
import { mountActions, mountAssets, mountDesktop, openLocalApp, validKey,
  type Key, type Id, type LocalApp, type LocalAppOptions } from "@hyperbot/local-app";

export function createTaskApp(options: LocalAppOptions): LocalApp {
  const { app } = openLocalApp(options, "hyperbot_task_session");
  mountAssets(app, {
    "/": [new URL("../public/index.html", import.meta.url), "text/html; charset=utf-8"],
    "/tasks.css": [new URL("../public/tasks.css", import.meta.url), "text/css; charset=utf-8"],
    "/tasks.js": [new URL("./ui.js", import.meta.url), "text/javascript; charset=utf-8"],
  });
  mountActions(app);
  mountDesktop(app);
  app.get("/api/workspace", async ({ localClient: client }) => {
    const [user, { features }] = await Promise.all([client.currentUser(), client.capabilities()]);
    return { user, features, bots: features.includes("direct-runs") ? await client.listBots() : [] };
  });
  app.post<{ Body: { name: string; instructions: string } }>("/api/bots", ({ body, localClient: client }) =>
    client.createBot(body.name, body.instructions));
  app.get<Id>("/api/bots/:id/conversations", ({ params, localClient: client }) => client.listConversations(params.id));
  app.post<Id & { Body: Partial<Key> }>("/api/bots/:id/conversations", ({ body, params, localClient: client }, reply) => {
    const key = body?.key;
    if (key !== undefined && !validKey(key)) return reply.code(400).send({ error: "invalid_request" });
    return client.createConversation(params.id, key);
  });
  app.get<{ Querystring: { before?: string; state?: RunState } }>("/api/runs", ({ query, localClient: client }) =>
    client.runs({ before: query.before, state: query.state, limit: 30 }));
  app.post<{ Body: Key & RunOptions & { botId: string; input: string } }>("/api/runs", ({ body, localClient: client }, reply) => {
    if (!validKey(body?.key)) return reply.code(400).send({ error: "invalid_request" });
    return client.createRun(body.botId, body.input, body.key, { conversationId: body.conversationId, artifactIds: body.artifactIds });
  });
  return app;
}

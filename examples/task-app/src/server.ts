import type { RunState } from "@hyperbot/contracts";
import { mountActions, mountAssets, mountDesktop, openLocalApp, stream, validKey,
  type Cursor, type Key, type Id, type LocalApp, type LocalAppOptions } from "@hyperbot/local-app";

export function createTaskApp(options: LocalAppOptions): LocalApp {
  const { app, client } = openLocalApp(options, "hyperbot_task_session");
  mountAssets(app, {
    "/": [new URL("../public/index.html", import.meta.url), "text/html; charset=utf-8"],
    "/tasks.css": [new URL("../public/tasks.css", import.meta.url), "text/css; charset=utf-8"],
    "/tasks.js": [new URL("./ui.js", import.meta.url), "text/javascript; charset=utf-8"],
  });
  mountActions(app, client);
  mountDesktop(app, client);
  app.get("/api/workspace", async () => {
    const [user, { features }] = await Promise.all([client.currentUser(), client.capabilities()]);
    return { user, features, bots: features.includes("direct-runs") ? await client.listBots() : [] };
  });
  app.post<{ Body: { name: string; instructions: string } }>("/api/bots", ({ body }) =>
    client.createBot(body.name, body.instructions));
  app.get<Id>("/api/bots/:id/conversations", ({ params }) => client.listConversations(params.id));
  app.post<Id>("/api/bots/:id/conversations", ({ params }) => client.createConversation(params.id));
  app.get<{ Querystring: { before?: string; state?: RunState } }>("/api/runs", ({ query }) =>
    client.runs({ before: query.before, state: query.state, limit: 30 }));
  app.post<{ Body: Key & { botId: string; input: string; conversationId?: string } }>("/api/runs", ({ body }, reply) => {
    if (!validKey(body?.key)) return reply.code(400).send({ error: "invalid_request" });
    return client.createRun(body.botId, body.input, body.key, body.conversationId);
  });
  app.get<Id>("/api/runs/:id/summary", ({ params }) => client.runSummary(params.id));
  app.get<Cursor>("/api/runs/:id/events", (request, reply) =>
    stream(request, reply, (cursor, signal) => client.events(request.params.id, cursor, signal)));
  return app;
}

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { ActionResolution, ComputerInput, MemberKind } from "@hyperbot/contracts";
import { HyperbotClient, HyperbotHttpError } from "@hyperbot/sdk";

export type LocalAppOptions = { baseUrl: string; credential: string; accessKey: string; applicationOrigin?: string };
export type LocalApp = FastifyInstance;
export type Id = { Params: { id: string } };
export type WithBody<Body> = Id & { Body: Body };
export type Cursor = Id & { Querystring: { cursor?: string } };
export type Key = { key: string };
export const validKey = (key: unknown): key is string => typeof key === "string" && /^[\x21-\x7e]{1,128}$/.test(key);
export const resourceId = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9-]{1,64}$/.test(value);
export const memberKind = (value: unknown): value is MemberKind => value === "user" || value === "bot";

const maxAge = 12 * 60 * 60;
const digest = (value: string) => createHash("sha256").update(value).digest();
const imports = JSON.stringify({ imports: {
  "@hyperbot/local-app/view": "/shared/view.js", "@hyperbot/local-app/desktop": "/shared/desktop.js",
  "@hyperbot/local-app/actions": "/shared/actions.js",
} });
const importsHash = createHash("sha256").update(imports).digest("base64");

export function openLocalApp({ baseUrl, credential, accessKey, applicationOrigin }: LocalAppOptions, cookie: string) {
  const app = Fastify({ bodyLimit: 65_536, forceCloseConnections: true });
  const client = new HyperbotClient(baseUrl, credential, { origin: applicationOrigin });
  const signingKey = randomBytes(32);
  const expectedAccess = digest(accessKey);
  const sign = (value: string) => createHmac("sha256", signingKey).update(value).digest("base64url");

  function session(request: FastifyRequest): boolean {
    const raw = request.headers.cookie?.split(/;\s*/).find((entry) => entry.startsWith(cookie + "="))?.slice(cookie.length + 1);
    const [expires, signature] = raw?.split(".") ?? [];
    if (!expires || !signature || !/^\d+$/.test(expires) || Number(expires) <= Date.now()) return false;
    return timingSafeEqual(digest(sign(expires)), digest(signature));
  }

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HyperbotHttpError) return reply.code(error.status).send({ error: error.code, feature: error.feature });
    const status: unknown = error instanceof Error && "statusCode" in error ? error.statusCode : undefined;
    if (typeof status === "number" && status >= 400 && status < 500) return reply.code(status).send({ error: "invalid_request" });
    return reply.code(502).send({ error: "hyperbot_unavailable" });
  });
  app.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff")
      .header("Referrer-Policy", "no-referrer").header("Cross-Origin-Resource-Policy", "same-origin")
      .header("Content-Security-Policy",
        `default-src 'none'; script-src 'self' 'sha256-${importsHash}'; style-src 'self'; img-src 'self' blob:; `
        + "connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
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
    if ((await client.currentUser()).kind === "service") {
      return reply.code(403).send({ error: "human_session_required" });
    }
    const expires = String(Date.now() + maxAge * 1000);
    return reply.header("Set-Cookie", `${cookie}=${expires}.${sign(expires)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`)
      .code(204).send();
  });
  app.post("/api/sign-out", async (_request, reply) => reply
    .header("Set-Cookie", `${cookie}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`).code(204).send());
  return { app, client };
}

export function mountAssets(app: FastifyInstance, assets: Record<string, [URL, string]>) {
  for (const [path, [file, type]] of Object.entries(assets)) {
    app.get(path, async (_request, reply) => {
      const data = await readFile(file);
      return reply.type(type).send(type.startsWith("text/html") ? data.toString("utf8")
        .replace("<!-- shared-imports -->", `<script type="importmap">${imports}</script>`) : data);
    });
  }
  for (const name of ["view", "desktop", "actions"]) {
    const file = new URL(`./ui/${name}.js`, import.meta.url);
    app.get(`/shared/${name}.js`, async (_request, reply) => reply.type("text/javascript; charset=utf-8").send(await readFile(file)));
  }
}

export function mountActions(app: FastifyInstance, client: HyperbotClient) {
  app.get<Id>("/api/runs/:id", ({ params }) => client.getRun(params.id));
  app.get<Id>("/api/runs/:id/summary", ({ params }) => client.runSummary(params.id));
  app.get<Cursor>("/api/runs/:id/events", (request, reply) =>
    stream(request, reply, (cursor, signal) => client.events(request.params.id, cursor, signal)));
  app.post<Id>("/api/runs/:id/cancel", ({ params }) => client.cancelRun(params.id));
  app.post<WithBody<Key>>("/api/runs/:id/retry-handoff", ({ params, body }, reply) =>
    validKey(body?.key) ? client.retryHandoff(params.id, body.key) : reply.code(400).send({ error: "invalid_request" }));
  app.post<WithBody<Key>>("/api/runs/:id/retry-automation", ({ params, body }, reply) =>
    validKey(body?.key) ? client.retryAutomation(params.id, body.key) : reply.code(400).send({ error: "invalid_request" }));
  app.get<Id>("/api/runs/:id/input-artifacts", ({ params }) => client.listInputArtifacts(params.id));
  app.get<Id>("/api/runs/:id/artifacts", ({ params }) => client.listArtifacts(params.id));
  app.get<Id>("/api/runs/:id/deliveries", ({ params }) => client.listResultDeliveries(params.id));
  app.post<{ Params: { id: string; deliveryId: string } }>("/api/runs/:id/deliveries/:deliveryId/retry",
    ({ params }) => client.retryResultDelivery(params.id, params.deliveryId));
  app.get<{ Querystring: { runId?: string } }>("/api/actions", ({ query }) => client.listActions(query.runId));
  app.get("/api/actions/inbox", () => client.actionInbox());
  app.get<Cursor>("/api/actions/events", (request, reply) =>
    stream(request, reply, (cursor, signal) => client.actionEvents(cursor, signal)));
  app.post<WithBody<ActionResolution>>("/api/actions/:id", ({ params, body }) => client.resolveAction(params.id, body));
  app.post<Id>("/api/artifacts/:id/publish", ({ params }) => client.publishArtifact(params.id));
  app.get<Id>("/api/artifacts/:id/download", async ({ params }, reply) => bytes(reply, await client.downloadArtifact(params.id)));
}

export function mountDesktop(app: FastifyInstance, client: HyperbotClient) {
  type DesktopQuery = Id & { Querystring: { runId?: string } };
  app.get<DesktopQuery>("/api/bots/:id/computer", ({ params, query }) => client.botComputer(params.id, query.runId));
  app.get<DesktopQuery>("/api/bots/:id/computer/frame", async (request, reply) => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    reply.raw.once("close", abort);
    try { return await bytes(reply, await client.computerFrame(request.params.id, controller.signal, request.query.runId)); }
    finally { reply.raw.off("close", abort); }
  });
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
}

export async function bytes(reply: FastifyReply, response: Response) {
  reply.type(response.headers.get("content-type") ?? "application/octet-stream");
  const disposition = response.headers.get("content-disposition");
  if (disposition) reply.header("Content-Disposition", disposition);
  return reply.send(Buffer.from(await response.arrayBuffer()));
}

export function stream(request: FastifyRequest<Cursor>, reply: FastifyReply,
                       events: (cursor: number, signal: AbortSignal) => AsyncGenerator<{ id: number }>) {
  const rawCursor = request.headers["last-event-id"] || request.query.cursor || "0";
  const cursor = Number(rawCursor);
  if (typeof rawCursor !== "string" || !/^\d+$/.test(rawCursor) || !Number.isSafeInteger(cursor)) {
    return reply.code(400).send({ error: "invalid_cursor" });
  }
  const controller = new AbortController();
  reply.raw.once("close", () => controller.abort());
  async function* frames() {
    yield `retry: 900\n\n`;
    try {
      for await (const event of events(cursor, controller.signal)) yield `id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`;
    } catch (error) {
      if (!controller.signal.aborted && error instanceof HyperbotHttpError && [401, 403, 404].includes(error.status)) {
        yield "event: unavailable\ndata: {}\n\n";
      }
    }
  }
  return reply.type("text/event-stream; charset=utf-8").header("X-Accel-Buffering", "no").send(Readable.from(frames()));
}

export async function startLocalApp(name: string, prefix: "HYPERBOT_CHAT" | "HYPERBOT_TASK", defaultPort: number,
                                    createApp: (options: LocalAppOptions) => FastifyInstance) {
  const credential = process.env[`${prefix}_CREDENTIAL`];
  const accessKey = process.env[`${prefix}_ACCESS_KEY`];
  if (!credential || !accessKey || accessKey.length < 24) {
    throw new Error(`Set ${prefix}_CREDENTIAL and a 24-character ${prefix}_ACCESS_KEY`);
  }
  const base = new URL(process.env.HYPERBOT_API_URL ?? "http://127.0.0.1:8701");
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname);
  if (base.username || base.password || !(base.protocol === "https:" || (loopback && base.protocol === "http:"))) {
    throw new Error("Use HTTPS for a remote Hyperbot API");
  }
  const app = createApp({ baseUrl: base.href, credential, accessKey, applicationOrigin: process.env[`${prefix}_ORIGIN`] || undefined });
  const address = await app.listen({ host: "127.0.0.1", port: Number(process.env[`${prefix}_PORT`] ?? defaultPort) });
  console.log(`${name} listening at ${address}`);
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => { void app.close(); });
}

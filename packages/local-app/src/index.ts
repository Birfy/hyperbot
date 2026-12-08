import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { ActionSubmission, ComputerInput, ComputerTakeoverTarget, MemberKind } from "@hyperbot/contracts";
import { maxUploadBytes } from "@hyperbot/contracts";
import { HyperbotClient, HyperbotHttpError } from "@hyperbot/sdk";

type LocalAppAccount = { credential: string; accessKey: string };
export type LocalAppOptions = { baseUrl: string; applicationOrigin?: string } & (
  LocalAppAccount | { accounts: readonly LocalAppAccount[] }
);
export type LocalApp = FastifyInstance;
export type Id = { Params: { id: string } };
export type WithBody<Body> = Id & { Body: Body };
export type Cursor = Id & { Querystring: { cursor?: string } };
export type Key = { key: string };
export const validKey = (key: unknown): key is string => typeof key === "string" && /^[\x21-\x7e]{1,128}$/.test(key);
export const resourceId = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9-]{1,64}$/.test(value);
export const memberKind = (value: unknown): value is MemberKind => value === "user" || value === "bot";

const maxAge = 12 * 60 * 60;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const imports = JSON.stringify({ imports: {
  "@hyperbot/local-app/view": "/shared/view.js", "@hyperbot/local-app/desktop": "/shared/desktop.js",
  "@hyperbot/local-app/actions": "/shared/actions.js", "@hyperbot/contracts": "/shared/contracts.js",
} });
const importsHash = createHash("sha256").update(imports).digest("base64");

declare module "fastify" {
  interface FastifyRequest {
    localClient: HyperbotClient;
    localSessionSignal: AbortSignal;
  }
}

export function openLocalApp(options: LocalAppOptions, cookie: string) {
  const { baseUrl, applicationOrigin } = options;
  // Default JSON bodies must fit a 64k-char Unicode message (hostExecutionInputLimit) as UTF-8.
  const app = Fastify({ bodyLimit: 1_048_576, forceCloseConnections: true });
  const accounts = new Map<string, HyperbotClient>();
  for (const { credential, accessKey } of "accounts" in options ? options.accounts : [options]) {
    const key = digest(accessKey);
    if (accounts.has(key)) throw new Error("Each local app account requires a distinct access key");
    accounts.set(key, new HyperbotClient(baseUrl, credential, { origin: applicationOrigin }));
  }
  if (!accounts.size) throw new Error("Configure at least one local app account");

  type Session = { client: HyperbotClient; controller: AbortController; timer: ReturnType<typeof setTimeout>; expiresAt: number };
  const sessions = new Map<string, Session>();
  function sessionId(request: FastifyRequest): string | undefined {
    return request.headers.cookie?.split(/;\s*/).find((entry) => entry.startsWith(cookie + "="))?.slice(cookie.length + 1);
  }
  function endSession(id?: string) {
    if (!id) return;
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    clearTimeout(session.timer);
    session.controller.abort();
  }
  const clearCookie = `${cookie}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
  app.decorateRequest("localClient");
  app.decorateRequest("localSessionSignal");
  app.addHook("preClose", async () => { for (const id of sessions.keys()) endSession(id); });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HyperbotHttpError) {
      if (error.status === 401 && request.localClient) {
        endSession(sessionId(request));
        return reply.header("Set-Cookie", clearCookie).code(401).send({ error: "sign_in_required" });
      }
      return reply.code(error.status).send({ error: error.code, feature: error.feature });
    }
    const status: unknown = error instanceof Error && "statusCode" in error ? error.statusCode : undefined;
    if (typeof status === "number" && status >= 400 && status < 500) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (code === "FST_ERR_CTP_INVALID_JSON_BODY" || code === "FST_ERR_CTP_EMPTY_JSON_BODY") {
        return reply.code(status).send({ error: "invalid_json" });
      }
      if (status === 413) return reply.code(status).send({
        error: request.routeOptions.url === "/api/artifacts/uploads" ? "upload_too_large" : "request_too_large",
      });
      if (status === 415) return reply.code(status).send({ error: "unsupported_media_type" });
      return reply.code(status).send({ error: status === 400 ? "invalid_request" : "request_failed" });
    }
    return reply.code(502).send({ error: "hyperbot_unavailable" });
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: "route_not_found" }));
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
    if (request.url.startsWith("/api/") && request.url !== "/api/sign-in") {
      const id = sessionId(request);
      const session = id && sessions.get(id);
      if (!session || session.expiresAt <= Date.now()) {
        endSession(id);
        return reply.code(401).send({ error: "sign_in_required" });
      }
      request.localClient = session.client;
      request.localSessionSignal = session.controller.signal;
    }
  });
  app.addHook("preHandler", async ({ params }, reply) => {
    if (params && typeof params === "object" && Object.entries(params).some(([key, value]) =>
      key === "kind" ? !memberKind(value) : !resourceId(value))) {
      return reply.code(400).send({ error: "invalid_request" });
    }
  });
  app.post<{ Body: { key?: string } }>("/api/sign-in", async (request, reply) => {
    const key = request.body?.key;
    const client = typeof key === "string" && accounts.get(digest(key));
    if (!client) return reply.code(401).send({ error: "invalid_access_key" });
    if ((await client.currentUser()).kind === "service") {
      return reply.code(403).send({ error: "human_session_required" });
    }
    endSession(sessionId(request));
    const id = randomBytes(32).toString("base64url");
    sessions.set(id, { client, controller: new AbortController(), expiresAt: Date.now() + maxAge * 1000,
      timer: setTimeout(() => endSession(id), maxAge * 1000).unref() });
    return reply.header("Set-Cookie", `${cookie}=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`)
      .code(204).send();
  });
  app.post("/api/sign-out", async (request, reply) => {
    endSession(sessionId(request));
    return reply.header("Set-Cookie", clearCookie).code(204).send();
  });
  return { app };
}

export function mountAssets(app: FastifyInstance, assets: Record<string, [URL, string]>) {
  for (const [path, [file, type]] of Object.entries(assets)) {
    app.get(path, async (_request, reply) => {
      const data = await readFile(file);
      return reply.type(type).send(type.startsWith("text/html") ? data.toString("utf8")
        .replace("<!-- shared-imports -->", `<script type="importmap">${imports}</script>`) : data);
    });
  }
  const contracts = new URL(import.meta.resolve("@hyperbot/contracts"));
  app.get("/shared/contracts.js", async (_request, reply) => reply.type("text/javascript; charset=utf-8").send(await readFile(contracts)));
  for (const name of ["view", "desktop", "actions"]) {
    const file = new URL(`./ui/${name}.js`, import.meta.url);
    app.get(`/shared/${name}.js`, async (_request, reply) => reply.type("text/javascript; charset=utf-8").send(await readFile(file)));
  }
}

export function mountPrivateConversations(app: FastifyInstance) {
  app.get<Id>("/api/bots/:id/conversations", ({ params, localClient: client }) => client.listConversations(params.id, { includePreview: true }));
  app.post<WithBody<Partial<Key> & { reuseExisting?: boolean }>>("/api/bots/:id/conversations",
    ({ body, params, localClient: client }, reply) => {
      const { key, reuseExisting } = body ?? {};
      if ((key !== undefined && !validKey(key)) || (reuseExisting !== undefined && typeof reuseExisting !== "boolean")) {
        return reply.code(400).send({ error: "invalid_request" });
      }
      return client.createConversation(params.id, key, { reuseExisting });
    });
}

export function mountActions(app: FastifyInstance) {
  type Retry = WithBody<Key & { expectedAttempt?: number }>;
  app.get<Id>("/api/runs/:id", ({ params, localClient }) => localClient.getRun(params.id));
  app.get<Id>("/api/runs/:id/summary", ({ params, localClient }) => localClient.runSummary(params.id));
  app.get<Cursor & { Querystring: { follow?: string } }>("/api/runs/:id/events", (request, reply) =>
    stream(request, reply, (cursor, signal) => request.localClient.events(request.params.id, cursor, signal,
      { follow: request.query.follow === "1" })));
  app.post<WithBody<{ expectedAttempt?: number }>>("/api/runs/:id/cancel", ({ params, body, localClient }) =>
    localClient.cancelRun(params.id, body?.expectedAttempt));
  app.get<Id & { Querystring: { attempt?: string } }>("/api/runs/:id/steering", ({ params, query, localClient }, reply) => {
    const attempt = query.attempt === undefined ? undefined : /^\d+$/.test(query.attempt) ? Number(query.attempt) : NaN;
    return attempt === undefined || Number.isSafeInteger(attempt)
      ? localClient.runSteering(params.id, attempt) : reply.code(400).send({ error: "invalid_run_attempt" });
  });
  app.post<WithBody<Key & { text: string; expectedAttempt?: number }>>("/api/runs/:id/steering", ({ params, body, localClient }, reply) =>
    validKey(body?.key) && typeof body.text === "string"
      ? localClient.steerRun(params.id, body.text, body.key, body.expectedAttempt) : reply.code(400).send({ error: "invalid_steering" }));
  app.post<Retry>("/api/runs/:id/retry-handoff", ({ params, body, localClient }, reply) =>
    validKey(body?.key) ? localClient.retryHandoff(params.id, body.key, body.expectedAttempt) : reply.code(400).send({ error: "invalid_request" }));
  app.post<Retry>("/api/runs/:id/retry-automation", ({ params, body, localClient }, reply) =>
    validKey(body?.key) ? localClient.retryAutomation(params.id, body.key, body.expectedAttempt) : reply.code(400).send({ error: "invalid_request" }));
  app.get<Id>("/api/runs/:id/input-artifacts", ({ params, localClient }) => localClient.listInputArtifacts(params.id));
  app.get<Id>("/api/runs/:id/artifacts", ({ params, localClient }) => localClient.listArtifacts(params.id));
  app.get<Id>("/api/runs/:id/deliveries", ({ params, localClient }) => localClient.listResultDeliveries(params.id));
  app.post<{ Params: { id: string; deliveryId: string } }>("/api/runs/:id/deliveries/:deliveryId/retry",
    ({ params, localClient }) => localClient.retryResultDelivery(params.id, params.deliveryId));
  app.get<{ Querystring: { runId?: string } }>("/api/actions", ({ query, localClient }) => localClient.listActions(query.runId));
  app.get("/api/actions/inbox", ({ localClient }) => localClient.actionInbox());
  app.get<Cursor>("/api/actions/events", (request, reply) =>
    stream(request, reply, (cursor, signal) => request.localClient.actionEvents(cursor, signal)));
  app.post<WithBody<ActionSubmission>>("/api/actions/:id", ({ params, body, localClient }) => localClient.resolveAction(params.id, body));
  app.post<Id>("/api/artifacts/:id/publish", ({ params, localClient }) => localClient.publishArtifact(params.id));
  app.get<Id>("/api/artifacts/:id/preview", ({ params, localClient }) => localClient.previewArtifact(params.id));
  app.get<Id>("/api/artifacts/:id/image", async ({ params, localClient }, reply) => bytes(reply, await localClient.artifactImage(params.id)));
  app.get<Id>("/api/artifacts/:id/download", async ({ params, localClient }, reply) => bytes(reply, await localClient.downloadArtifact(params.id)));
  app.register(async (uploads) => {
    uploads.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
    uploads.post<{ Querystring: { groupId?: string }; Body: Buffer }>("/api/artifacts/uploads", { bodyLimit: maxUploadBytes },
      async ({ query, body, headers, localClient }, reply) => {
        const filename = headers["x-hyperbot-file-name"];
        const key = headers["idempotency-key"];
        if (!validKey(key) || typeof filename !== "string" || !Buffer.isBuffer(body)) {
          return reply.code(400).send({ error: "invalid_artifact_upload" });
        }
        let name: string;
        try { name = decodeURIComponent(filename); }
        catch { return reply.code(400).send({ error: "invalid_artifact_upload" }); }
        const file = await localClient.uploadArtifact(name, new Blob([Uint8Array.from(body)]), key, query.groupId);
        return reply.code(201).send(file);
      });
  });
}

export function mountDesktop(app: FastifyInstance) {
  type DesktopQuery = Id & { Querystring: { runId?: string } };
  app.get<DesktopQuery>("/api/bots/:id/computer", ({ params, query, localClient }) => localClient.botComputer(params.id, query.runId));
  app.get<DesktopQuery>("/api/bots/:id/computer/frame", (request, reply) => {
    const lease = request.headers["x-hyperbot-computer-lease"];
    return withDesktopRequest(request.localSessionSignal, reply, async (signal) =>
      bytes(reply, await request.localClient.computerFrame(request.params.id, signal, request.query.runId,
        typeof lease === "string" ? lease : undefined)));
  });
  app.post<Id>("/api/bots/:id/computer/wake", ({ params, localClient }) => localClient.wakeComputer(params.id));
  app.post<Id>("/api/bots/:id/computer/sleep", ({ params, localClient }) => localClient.sleepComputer(params.id));
  app.post<WithBody<ComputerTakeoverTarget>>("/api/bots/:id/computer/lease", ({ params, body, localClient }) =>
    localClient.takeOverComputer(params.id, body));
  app.post<WithBody<{ token: string; input: ComputerInput }>>("/api/bots/:id/computer/input", ({ params, body, localClient, localSessionSignal }, reply) =>
    withDesktopRequest(localSessionSignal, reply, async (signal) => {
      try { await localClient.sendComputerInput(params.id, body.token, body.input, signal); }
      catch (error) {
        if (signal.aborted) return reply.code(409).send({ error: "computer_input_cancelled" });
        throw error;
      }
      return reply.code(204).send();
    }));
  app.delete<WithBody<{ token: string }>>("/api/bots/:id/computer/lease", async ({ params, body, localClient }, reply) => {
    await localClient.returnComputer(params.id, body.token);
    return reply.code(204).send();
  });
}

async function withDesktopRequest<T>(session: AbortSignal, reply: FastifyReply, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (reply.raw.destroyed) abort();
  else reply.raw.once("close", abort);
  try { return await operation(AbortSignal.any([controller.signal, session])); }
  finally { reply.raw.off("close", abort); }
}

export async function bytes(reply: FastifyReply, response: Response) {
  reply.type(response.headers.get("content-type") ?? "application/octet-stream");
  const disposition = response.headers.get("content-disposition");
  if (disposition) reply.header("Content-Disposition", disposition);
  return reply.send(Buffer.from(await response.arrayBuffer()));
}

export function stream(request: FastifyRequest<{ Querystring: Cursor["Querystring"] }>, reply: FastifyReply,
                       events: (cursor: number, signal: AbortSignal) => AsyncGenerator<{ id: number }>) {
  const rawCursor = request.headers["last-event-id"] || request.query.cursor || "0";
  const cursor = Number(rawCursor);
  if (typeof rawCursor !== "string" || !/^\d+$/.test(rawCursor) || !Number.isSafeInteger(cursor)) {
    return reply.code(400).send({ error: "invalid_cursor" });
  }
  const controller = new AbortController();
  reply.raw.once("close", () => controller.abort());
  const signal = AbortSignal.any([controller.signal, request.localSessionSignal]);
  async function* frames() {
    yield `retry: 900\n\n`;
    try {
      for await (const event of events(cursor, signal)) {
        if (signal.aborted) return;
        yield `id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`;
      }
    } catch (error) {
      if (!signal.aborted && error instanceof HyperbotHttpError && [401, 403, 404].includes(error.status)) {
        yield "event: unavailable\ndata: {}\n\n";
      }
    }
  }
  return reply.type("text/event-stream; charset=utf-8").header("X-Accel-Buffering", "no").send(Readable.from(frames()));
}

async function configuredAccounts(path: string, variable: string): Promise<LocalAppAccount[]> {
  let data: unknown;
  try { data = JSON.parse(await readFile(path, "utf8")); }
  catch { throw new Error(`Could not read the JSON account file from ${variable}`); }
  if (!Array.isArray(data) || !data.length) throw new Error(`${variable} must contain a nonempty account array`);
  return data.map((item: unknown) => {
    const account = item !== null && typeof item === "object" ? item as Partial<LocalAppAccount> : undefined;
    if (typeof account?.credential !== "string" || !account.credential || typeof account.accessKey !== "string" || account.accessKey.length < 24) {
      throw new Error(`Each entry in ${variable} needs a credential and an access key of at least 24 characters`);
    }
    return { credential: account.credential, accessKey: account.accessKey };
  });
}

export async function startLocalApp(name: string, prefix: "HYPERBOT_CHAT" | "HYPERBOT_TASK", defaultPort: number,
                                    createApp: (options: LocalAppOptions) => FastifyInstance) {
  const accountVariable = `${prefix}_ACCOUNTS_FILE`;
  const file = process.env[accountVariable];
  const credential = process.env[`${prefix}_CREDENTIAL`];
  const accessKey = process.env[`${prefix}_ACCESS_KEY`];
  const base = URL.parse(process.env.HYPERBOT_API_URL ?? "http://127.0.0.1:8701");
  if (!base) throw new Error("HYPERBOT_API_URL must be a valid Hyperbot API URL");
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname);
  if (base.username || base.password) throw new Error("HYPERBOT_API_URL must not contain credentials");
  if (!(base.protocol === "https:" || (loopback && base.protocol === "http:"))) {
    throw new Error("Use HTTPS for a remote Hyperbot API");
  }
  let accounts: LocalAppAccount[];
  if (file) accounts = await configuredAccounts(file, accountVariable);
  else {
    if (!credential || !accessKey || accessKey.length < 24) {
      throw new Error(`Set ${accountVariable} or configure ${prefix}_CREDENTIAL and a 24-character ${prefix}_ACCESS_KEY`);
    }
    accounts = [{ credential, accessKey }];
  }
  const app = createApp({ baseUrl: base.href, accounts, applicationOrigin: process.env[`${prefix}_ORIGIN`] || undefined });
  const address = await app.listen({ host: "127.0.0.1", port: Number(process.env[`${prefix}_PORT`] ?? defaultPort) });
  console.log(`${name} listening at ${address}`);
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => { void app.close(); });
}

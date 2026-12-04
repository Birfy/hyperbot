import { randomUUID, timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyReply } from "fastify";
import { maxDesktopArtifactBytes, type ComputerBackend } from "@hyperbot/core";
import { DesktopExportError, desktopArtifactHeader, desktopFilenameHeader, desktopHeight, desktopIdPattern, desktopInstanceHeader, desktopRunHeader,
  desktopRevision, desktopToken, desktopWidth, maxDesktopBrowserBytes, maxDesktopShellBytes, maxDesktopWindowBytes, parseBrowserCommand, parseShellCommand, parseComputerInput,
  safeDesktopAppName, safeDesktopExport, safeDesktopName, validComputerFrame } from "@hyperbot/computer-protocol";

type DesktopRoute = { Params: { id: string } };
const catalog = "/v1/desktops";
const binary = "application/octet-stream";

export function createDesktopHost(backend: ComputerBackend, token: string, maxActive = 2, providerRevision = "embedded") {
  if (backend.width !== desktopWidth || backend.height !== desktopHeight || !backend.exportFile || !backend.stageArtifact) {
    throw new Error("Desktop host protocol v1 requires 1024x768 desktops with file transfer");
  }
  if (!Number.isSafeInteger(maxActive) || maxActive < 1 || maxActive > 20) throw new Error("Invalid desktop host capacity");
  const exportFile = backend.exportFile.bind(backend);
  const stageArtifact = backend.stageArtifact.bind(backend);
  const expected = Buffer.from(`Bearer ${desktopToken(token)}`);
  const instance = randomUUID();
  const pending = new Map<string, Promise<unknown>>();
  let activation: Promise<unknown> = Promise.resolve();
  const app = Fastify({ bodyLimit: 32_768, requestTimeout: 20_000, forceCloseConnections: "idle" });
  app.addContentTypeParser(binary, { parseAs: "buffer" }, (_request, body, done) => done(null, body));

  app.addHook("onRequest", async ({ headers, method, url }, reply) => {
    const received = Buffer.from(headers.authorization ?? "");
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
      return reply.code(401).send({ error: "desktop_host_unauthorized" });
    }
    reply.header(desktopInstanceHeader, instance).header("cache-control", "no-store");
    if ((method !== "GET" || url !== catalog) && headers[desktopInstanceHeader] !== instance) {
      return reply.code(409).send({ error: "desktop_host_generation_changed" });
    }
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof DesktopExportError) return reply.code(error.status).send({ error: error.code });
    const code = error && typeof error === "object" && "statusCode" in error ? error.statusCode : undefined;
    const status = typeof code === "number" && code >= 400 && code < 500 ? code : 503;
    return reply.code(status).send({ error: status === 503 ? "desktop_backend_unavailable" : "invalid_desktop_request" });
  });

  async function onDesktop<T>(reply: FastifyReply, id: string, action: (signal: AbortSignal) => Promise<T>) {
    if (!desktopIdPattern.test(id)) return reply.code(400).send({ error: "invalid_computer_id" });
    const controller = new AbortController();
    const disconnected = () => controller.abort();
    reply.raw.once("close", disconnected);
    const task = (pending.get(id) ?? Promise.resolve()).then(() => {
      if (reply.raw.destroyed) disconnected();
      controller.signal.throwIfAborted();
      return action(controller.signal);
    });
    const settled = task.catch(() => {});
    pending.set(id, settled);
    try { return await task; }
    finally {
      reply.raw.off("close", disconnected);
      if (pending.get(id) === settled) pending.delete(id);
    }
  }

  app.get(catalog, async () => {
    const running = await backend.running();
    const implementation = backend.checkpointRevision?.();
    if (backend.checkpointRevision && implementation === undefined) throw new Error("Desktop backend revision unavailable");
    return { running, shell: !!backend.runShell && backend.shellAvailable !== false, browser: !!backend.browser && backend.browserAvailable !== false,
      revision: desktopRevision(providerRevision, implementation ?? "") };
  });
  app.post<DesktopRoute>(`${catalog}/:id/wake`, async ({ params: { id } }, reply) =>
    onDesktop(reply, id, (signal) => {
      const started = activation.then(async () => {
        signal.throwIfAborted();
        const running = await backend.running();
        signal.throwIfAborted();
        if (!running.includes(id) && running.length >= maxActive) return reply.code(429).send({ error: "computer_capacity_reached" });
        await backend.start(id);
        return reply.code(204).send();
      });
      activation = started.catch(() => {});
      return started;
    }));
  app.post<DesktopRoute>(`${catalog}/:id/sleep`, async ({ params: { id } }, reply) =>
    onDesktop(reply, id, async () => { await backend.stop(id); return reply.code(204).send(); }));
  app.get<DesktopRoute>(`${catalog}/:id/frame`, async ({ params: { id } }, reply) =>
    onDesktop(reply, id, async (signal) => {
      const bytes = await backend.snapshot(id, signal);
      if (!validComputerFrame(bytes)) throw new Error("The Docker desktop produced an invalid frame");
      return reply.type("image/png").send(Buffer.from(bytes));
    }));
  if (backend.readWindow) {
    const readWindow = backend.readWindow.bind(backend);
    app.post<DesktopRoute>(`${catalog}/:id/window`, async ({ params: { id }, body }, reply) => {
      const application = (body as { application?: unknown } | undefined)?.application;
      if (application !== null && !safeDesktopAppName(application)) return reply.code(400).send({ error: "invalid_desktop_application" });
      return onDesktop(reply, id, async (signal) => {
        const text = await readWindow(id, application, signal);
        if (!text.trim() || Buffer.byteLength(text) > maxDesktopWindowBytes) throw new Error("Invalid desktop window observation");
        return reply.type("text/plain; charset=utf-8").send(text);
      });
    });
  }
  if (backend.runShell) {
    const execute = backend.runShell.bind(backend);
    app.post<DesktopRoute>(`${catalog}/:id/shell`, { bodyLimit: maxDesktopShellBytes }, async ({ params: { id }, body }, reply) => {
      if (backend.shellAvailable === false) return reply.code(404).send({ error: "shell_unavailable" });
      const request = body as { command?: unknown; runId?: unknown } | undefined;
      const command = parseShellCommand(request?.command);
      const runId = request?.runId;
      if (!command || typeof runId !== "string" || !desktopIdPattern.test(runId)) {
        return reply.code(400).send({ error: "invalid_shell_request" });
      }
      return onDesktop(reply, id, async signal => {
        const text = await execute(id, { runId, command }, signal);
        if (!text.trim() || Buffer.byteLength(text) > maxDesktopShellBytes) throw new Error("Invalid shell receipt");
        return reply.type("text/plain; charset=utf-8").send(text);
      });
    });
  }
  if (backend.browser) {
    const browser = backend.browser.bind(backend);
    app.post<DesktopRoute>(`${catalog}/:id/browser`, async ({ params: { id }, body }, reply) => {
      if (backend.browserAvailable === false) return reply.code(404).send({ error: "browser_unavailable" });
      const action = parseBrowserCommand(body);
      if (!action) return reply.code(400).send({ error: "invalid_browser_command" });
      return onDesktop(reply, id, async (signal) => {
        const text = await browser(id, action, signal);
        if (!text.trim() || Buffer.byteLength(text) > maxDesktopBrowserBytes) throw new Error("Invalid desktop browser response");
        return reply.type("text/plain; charset=utf-8").send(text);
      });
    });
  }
  app.post<DesktopRoute>(`${catalog}/:id/input`, async ({ params: { id }, body }, reply) => {
    const action = parseComputerInput(body, backend.width, backend.height);
    if (!action) return reply.code(400).send({ error: "invalid_computer_input" });
    return onDesktop(reply, id, async (signal) => {
      await backend.input(id, action, signal);
      return reply.code(204).send();
    });
  });
  app.post<DesktopRoute>(`${catalog}/:id/clipboard`, async ({ params: { id } }, reply) =>
    onDesktop(reply, id, async () => { await backend.clearClipboard(id); return reply.code(204).send(); }));
  app.post<DesktopRoute>(`${catalog}/:id/export`, async ({ params: { id }, body }, reply) => {
    const path = (body as { path?: unknown } | undefined)?.path;
    if (!safeDesktopExport(path)) return reply.code(400).send({ error: "invalid_desktop_file" });
    return onDesktop(reply, id, async (signal) => {
      const bytes = await exportFile(id, path, signal);
      if (bytes.byteLength > maxDesktopArtifactBytes) throw new Error("The desktop file exceeds the artifact limit");
      return reply.type(binary).send(Buffer.from(bytes));
    });
  });
  app.post<DesktopRoute>(`${catalog}/:id/stage`, { bodyLimit: maxDesktopArtifactBytes }, async ({ params: { id }, headers, body }, reply) => {
    const runId = headers[desktopRunHeader];
    const artifactId = headers[desktopArtifactHeader];
    const filename = headers[desktopFilenameHeader];
    let name;
    try { if (typeof filename === "string") name = decodeURIComponent(filename); }
    catch { return reply.code(400).send({ error: "invalid_desktop_attachment" }); }
    if (typeof runId !== "string" || !desktopIdPattern.test(runId) || typeof artifactId !== "string" || !desktopIdPattern.test(artifactId)
      || !safeDesktopName(name) || name.length > 120) return reply.code(400).send({ error: "invalid_desktop_attachment" });
    if (!Buffer.isBuffer(body) && !(body === undefined && headers["content-type"] === binary && headers["content-length"] === "0")) {
      return reply.code(415).send({ error: "desktop_attachment_requires_binary" });
    }
    const bytes = Buffer.isBuffer(body) ? body : Buffer.alloc(0);
    return onDesktop(reply, id, async (signal) => ({ path: await stageArtifact(id, runId, { id: artifactId, name }, bytes, signal) }));
  });
  app.addHook("onClose", async () => { await Promise.all(pending.values()); });
  return app;
}

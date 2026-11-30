import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { modelReply } from "./support/openai.mjs";
import { start, stop } from "./support/process.mjs";

test("profiles omit integrations from minimal startup and preserve Bot data when an application provider is installed", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-profiles-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const hook = join(folder, "minimal.mjs");
  await writeFile(hook, `import { registerHooks } from "node:module";
registerHooks({ resolve(url, context, next) {
  if (/composio\\.js|docker-computer\\.js|remote-computer\\.js|schedule-api\\.js|webhook-api\\.js|@composio\\/core|@hyperbot\\/(?:local-app|automation|composio|computer\\/(?:docker|remote|host))/.test(url)) {
    throw new Error(\"Minimal profile loaded an application adapter\");
  }
  return next(url, context);
} });`);
  const profile = join(folder, "application.json");
  await writeFile(profile, JSON.stringify({ base: "application", extensions: ["./desktop.mjs", "./runtime.mjs"], disableFeatures: ["webhooks"] }));
  const execution = new URL("../packages/execution/dist/index.js", import.meta.url);
  const http = new URL("../packages/http/dist/index.js", import.meta.url);
  await writeFile(join(folder, "runtime.mjs"), `import { createQueue, executionServices } from ${JSON.stringify(execution.href)};
    import { createApi, httpServices } from ${JSON.stringify(http.href)};
    export default { apiVersion: 1, id: "fixture-runtime", version: "1", plugins: [{
      id: "fixture-queue", version: "1", provides: [executionServices.queue], activate(host) {
        host.provide(executionServices.queue, (store, runtime, contexts, memories, retriever, report, tools, artifacts, _limit, ...options) =>
          createQueue(store, runtime, contexts, memories, retriever, report, tools, artifacts, 4, ...options));
      },
    }, {
      id: "fixture-api", version: "1", requires: [executionServices.queue], provides: [httpServices.api], activate(host) {
        const queueFactory = host.require(executionServices.queue);
        host.provide(httpServices.api, (options) => {
          const app = createApi({ ...options, queueFactory });
          app.addHook("onRequest", async (_request, reply) => { reply.header("x-profile-fixture", "application"); });
          return app;
        });
      },
    }] };`);
  await writeFile(join(folder, "desktop.mjs"), `const computerBackend = { id: "computer-backend" };
export default { apiVersion: 1, id: "fixture-desktop", version: "1", plugins: [{
  id: "profile-computer-backend", version: "1", provides: [computerBackend], activate(host) {
    const running = new Set();
    host.provide(computerBackend, { backend: {
      width: 900, height: 600, async running() { return [...running]; },
      async start(id) { running.add(id); }, async stop(id) { running.delete(id); },
      async snapshot() { throw new Error("Unused in this fixture"); }, async input() {}, async clearClipboard() {},
    } });
  },
}] };`);
  const model = createServer(async (request, response) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    modelReply(response, body, { role: "assistant", content: "Profile ready." }, { id: randomUUID(), model: "profile-fixture" });
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => model.close(resolve)));
  const workerToken = "profile-fixture-worker-credential";
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_PORT: "0", HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_MODEL: "profile-fixture",
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, HYPERBOT_MODEL_KEY: "fixture",
  }, "Hyperbot worker listening at ");
  const token = "profile-fixture-api-credential";
  const boot = (options) => start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_PORT: "0", HYPERBOT_API_TOKEN: token, HYPERBOT_WORKER_TOKEN: workerToken,
    HYPERBOT_WORKER_URL: worker.address, HYPERBOT_DB: join(folder, "state.db"),
    HYPERBOT_DESKTOP_SOCKET: "", HYPERBOT_COMPOSIO_API_KEY: "",
    HYPERBOT_COMPOSIO_TOOLKITS: "", ...options,
  }, "Hyperbot API listening at ");
  const unavailable = { status: 503, code: "capability_unavailable" };
  const minimal = await boot({ HYPERBOT_PROFILE: "minimal", NODE_OPTIONS: `--import=${pathToFileURL(hook).href}`,
    HYPERBOT_DESKTOP_SOCKET: "/unused", HYPERBOT_COMPOSIO_API_KEY: "unused" });
  const solo = new HyperbotClient(minimal.address, token);
  const caps = await solo.capabilities();
  for (const feature of ["desktop-cua", "app-connections", "connection-settings", "group-chat", "webhooks", "schedules"]) assert(!caps.features.includes(feature));
  const bot = await solo.createBot("Profile test", "Answer plainly.");
  const computer = await solo.botComputer(bot.id);
  assert.equal(computer.state, "disabled");
  await assert.rejects(solo.wakeComputer(bot.id), unavailable);
  await assert.rejects(solo.listConnections(), unavailable);
  const run = await solo.createRun(bot.id, "Check the profile", randomUUID());
  assert.equal((await solo.waitForRun(run.id, undefined, AbortSignal.timeout(5_000))).output, "Profile ready.");
  await stop(minimal.child);

  const application = await boot({ HYPERBOT_PROFILE: profile });
  const full = new HyperbotClient(application.address, token);
  const health = await fetch(new URL("/v1/health", application.address), { headers: { authorization: `Bearer ${token}` } });
  assert.equal(health.headers.get("x-profile-fixture"), "application");
  assert.equal((await health.json()).queue.limit, 4);
  const callback = await fetch(new URL("/internal/v1/agent-state", application.address), {
    method: "POST", headers: { authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: "{}",
  });
  assert.equal(callback.status, 404);
  const installed = await full.capabilities();
  assert(installed.features.includes("group-chat"));
  assert(installed.features.includes("connection-settings"));
  assert(!installed.features.includes("app-connections"));
  assert(installed.features.includes("desktop-cua"));
  assert(!installed.features.includes("webhooks"));
  const awake = await full.wakeComputer(bot.id);
  assert.equal(awake.id, computer.id);
  assert.equal(awake.width, 900);
  assert.equal((await full.getRun(run.id)).output, "Profile ready.");
  const room = await full.createGroup("Explicit application profile");
  await stop(application.child);

  const defaultProfile = await boot({ HYPERBOT_PROFILE: "" });
  const personal = new HyperbotClient(defaultProfile.address, token);
  assert(!(await personal.capabilities()).features.includes("group-chat"));
  await assert.rejects(personal.createGroup("Disabled by default"), unavailable);
  assert.equal((await personal.getRun(run.id)).output, "Profile ready.");
  await stop(defaultProfile.child);

  const reopened = await boot({ HYPERBOT_PROFILE: profile });
  const shared = new HyperbotClient(reopened.address, token);
  assert.equal((await shared.conversation(room.id)).kind, "group");
});

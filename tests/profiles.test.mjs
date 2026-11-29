import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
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
  await writeFile(profile, JSON.stringify({ base: "application", extensions: ["./desktop.mjs"], disableFeatures: ["webhooks"] }));
  await writeFile(join(folder, "desktop.mjs"), `const computerBackend = { id: "computer-backend" };
export default { apiVersion: 1, id: "fixture-desktop", version: "1", plugins: [{
  id: "bot-computer", version: "1", provides: [computerBackend], activate(host) {
    const running = new Set();
    host.provide(computerBackend, { backend: {
      width: 900, height: 600, async running() { return [...running]; },
      async start(id) { running.add(id); }, async stop(id) { running.delete(id); },
      async snapshot() { throw new Error("Unused in this fixture"); }, async input() {}, async clearClipboard() {},
    } });
  },
}] };`);
  const worker = createServer(async (request, response) => {
    const message = request.method === "GET" ? { protocol: 1, workerId: "a".repeat(32) }
      : { protocol: 1, runId: JSON.parse(Buffer.concat(await Array.fromAsync(request))).runId, output: "Profile ready." };
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(message));
  });
  await new Promise((resolve) => worker.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => worker.close(resolve)));
  const token = "profile-fixture-api-credential";
  const boot = (options) => start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_PORT: "0", HYPERBOT_API_TOKEN: token, HYPERBOT_WORKER_TOKEN: "profile-fixture-worker-credential",
    HYPERBOT_WORKER_URL: `http://127.0.0.1:${worker.address().port}`, HYPERBOT_DB: join(folder, "state.db"),
    HYPERBOT_PERSISTENT_AGENT: "0", HYPERBOT_SERVER_EXTENSION: "", HYPERBOT_SERVER_EXTENSIONS: "[]",
    HYPERBOT_DISABLED_FEATURES: "", HYPERBOT_DESKTOP_SOCKET: "", HYPERBOT_COMPOSIO_API_KEY: "",
    HYPERBOT_COMPOSIO_TOOLKITS: "", ...options,
  }, "Hyperbot API listening at ");
  const unavailable = { status: 503, code: "capability_unavailable" };
  const minimal = await boot({ HYPERBOT_PROFILE: "minimal", NODE_OPTIONS: `--import=${pathToFileURL(hook).href}`,
    HYPERBOT_DESKTOP_SOCKET: "/unused", HYPERBOT_COMPOSIO_API_KEY: "unused" });
  const solo = new HyperbotClient(minimal.address, token);
  const caps = await solo.capabilities();
  for (const feature of ["desktop-cua", "app-connections", "group-chat", "webhooks", "schedules"]) assert(!caps.features.includes(feature));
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
  const installed = await full.capabilities();
  assert(installed.features.includes("group-chat"));
  assert(installed.features.includes("desktop-cua"));
  assert(!installed.features.includes("webhooks"));
  const awake = await full.wakeComputer(bot.id);
  assert.equal(awake.id, computer.id);
  assert.equal(awake.width, 900);
  assert.equal((await full.getRun(run.id)).output, "Profile ready.");
});

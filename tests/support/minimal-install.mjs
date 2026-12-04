import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { deepSeekSettings } from "./live-dependencies.mjs";
import { modelReply } from "./openai.mjs";
import { start, stop } from "./process.mjs";

export async function verifyMinimalInstallation(t, { directory, application, live = false }) {
  assert(directory, "Install @hyperbot/platform with --no-optional and set HYPERBOT_MINIMAL_DIR");
  const deployed = join(directory, "dist", "index.js");
  const entrypoint = await realpath(existsSync(deployed) ? deployed : createRequire(join(directory, "package.json")).resolve("@hyperbot/platform"));
  assert(entrypoint.startsWith(await realpath(directory) + sep));
  const installed = await readdir(join(directory, "node_modules", ".pnpm"));
  assert(!installed.some((name) => /^@hyperbot\+(sandbox|computer|composio|http|chat|local-app|task-app)@|^@composio\+|^fastify@/.test(name)));
  const resolve = createRequire(entrypoint).resolve;
  for (const name of ["@hyperbot/sandbox", "@hyperbot/computer/remote", "@hyperbot/composio", "@hyperbot/http", "@hyperbot/chat", "fastify"]) {
    assert.throws(() => resolve(name), { code: "MODULE_NOT_FOUND" });
  }
  const { openHyperbot } = await import(pathToFileURL(entrypoint).href);
  const marker = `MIN-${randomUUID().slice(0, 8)}`;
  let settings, model;
  if (live) {
    if (existsSync(".env")) process.loadEnvFile();
    settings = deepSeekSettings();
  } else {
    model = createServer(async (request, response) => {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
      assert(JSON.stringify(body.messages).includes(marker));
      modelReply(response, body, { role: "assistant", content: marker }, { id: randomUUID(), model: "minimal-fixture" });
    });
    await new Promise((resolveListening) => model.listen(0, "127.0.0.1", resolveListening));
    t.after(() => new Promise((resolveClose) => model.close(resolveClose)));
    settings = { key: "fixture", model: "minimal-fixture", url: `http://127.0.0.1:${model.address().port}/v1` };
  }
  const token = randomUUID();
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_PORT: "0", HYPERBOT_WORKER_TOKEN: token,
    HYPERBOT_MODEL: settings.model, HYPERBOT_MODEL_KEY: settings.key, HYPERBOT_MODEL_URL: settings.url.toString(),
  }, "Hyperbot worker listening at ", { includeDiagnostics: false });
  const state = await mkdtemp(join(tmpdir(), "hyperbot-profile-data-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const options = { database: join(state, "state.sqlite"), worker: { url: worker.address, token } };
  const runtime = await openHyperbot({ ...options, profile: "minimal" });
  const optionalFeatures = ["group-chat", "schedules", "webhooks", "app-connections", "desktop-cua"];
  let bot, chat, memory, first;
  async function answer(app, botId, chatId) {
    const { run } = app.store.enqueue(botId, chatId, `Reply with exactly ${marker} and nothing else.`, randomUUID());
    app.queue.wake();
    const signal = AbortSignal.timeout(55_000);
    let result = app.store.getRun(run.id);
    while (result.state === "queued" || result.state === "running") {
      await sleep(30, undefined, { signal });
      result = app.store.getRun(run.id);
    }
    assert.equal(result.state, "succeeded", result.error);
    assert.equal(result.output.trim(), marker);
    const trace = app.executionEventPage(run.id, 0, app.store.access.admin());
    assert.equal(trace.terminal, true);
    assert.equal(trace.events.at(-1)?.state, "succeeded");
    return result;
  }
  try {
    assert(optionalFeatures.every((feature) => !runtime.store.features.enabled(feature)));
    bot = runtime.store.createBot("Minimal deployment", "Return the requested reference code exactly.");
    chat = runtime.store.createConversation(bot.id, "local-owner");
    memory = runtime.store.addMemory(bot.id, "Use the approved deployment format.");
    first = await answer(runtime, bot.id, chat.id);
  } finally {
    await runtime.close();
  }
  if (application && !live) {
    const fullEntrypoint = await realpath(createRequire(join(application, "package.json")).resolve("@hyperbot/platform"));
    assert(fullEntrypoint.startsWith(await realpath(application) + sep));
    const { openHyperbot: openApplication } = await import(pathToFileURL(fullEntrypoint).href);
    const app = await openApplication({ ...options, profile: "application" });
    try {
      assert(optionalFeatures.every((feature) => app.store.features.enabled(feature)));
      assert.deepEqual(app.store.getBot(bot.id), bot);
      assert.deepEqual(app.store.listMemories(bot.id), [memory]);
      assert.deepEqual(app.store.listRuns(chat.id), [first]);
      const group = app.store.groups.create("Release smoke group", "local-owner");
      assert.deepEqual(app.store.groups.get(group.id), group);
      const continued = await answer(app, bot.id, chat.id);
      assert.notEqual(continued.id, first.id);
      assert.equal(continued.conversationId, chat.id);
      t.diagnostic("Packed minimal and application profiles ran against the same Bot, conversation, and memory data.");
    } finally { await app.close(); }
  }
  await stop(worker.child);
}

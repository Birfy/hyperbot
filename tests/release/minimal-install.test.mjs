import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { deepSeekSettings } from "../support/live-dependencies.mjs";
import { modelReply } from "../support/openai.mjs";
import { start, stop } from "../support/process.mjs";

test("a deployed minimal profile runs Agent Core without sandbox, desktop, connector, or application packages", { timeout: 85_000 }, async (t) => {
  const directory = process.env.HYPERBOT_MINIMAL_DIR;
  assert(directory, "Deploy @hyperbot/platform with --no-optional and set HYPERBOT_MINIMAL_DIR");
  const entrypoint = join(directory, "dist", "index.js");
  const installed = await readdir(join(directory, "node_modules", ".pnpm"));
  assert(!installed.some((name) => /^@hyperbot\+(sandbox|computer|composio|http|chat|local-app|task-app)@|^@composio\+|^fastify@/.test(name)));
  const resolve = createRequire(entrypoint).resolve;
  for (const name of ["@hyperbot/sandbox", "@hyperbot/computer/remote", "@hyperbot/composio", "@hyperbot/http", "@hyperbot/chat", "fastify"]) {
    assert.throws(() => resolve(name), { code: "MODULE_NOT_FOUND" });
  }
  const { openHyperbot } = await import(pathToFileURL(entrypoint).href);
  const marker = `MIN-${randomUUID().slice(0, 8)}`;
  const live = process.env.HYPERBOT_MINIMAL_LIVE === "1";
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
  const runtime = await openHyperbot({ database: ":memory:", profile: "minimal", worker: { url: worker.address, token } });
  try {
    const bot = runtime.store.createBot("Minimal deployment", "Return the requested reference code exactly.");
    const { run } = runtime.store.enqueue(bot.id, null, `Reply with exactly ${marker} and nothing else.`, randomUUID());
    runtime.queue.wake();
    const signal = AbortSignal.timeout(55_000);
    let result = runtime.store.getRun(run.id);
    while (result.state === "queued" || result.state === "running") {
      await sleep(30, undefined, { signal });
      result = runtime.store.getRun(run.id);
    }
    assert.equal(result.state, "succeeded", result.error);
    assert.equal(result.output.trim(), marker);
  } finally {
    try { await runtime.close(); }
    finally { await stop(worker.child); }
  }
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { agentServices } from "../packages/core/dist/index.js";
import { trustedHostExecutionPlugin } from "../packages/execution/dist/index.js";
import { createApi } from "../packages/http/dist/index.js";
import { localOwnerId } from "../packages/persistence/dist/access.js";
import { Store } from "../packages/persistence/dist/store.js";
import { activateHyperbotProfile } from "../packages/platform/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { webSearchService, webSearchToolPlugin } from "../packages/web-search/dist/index.js";
import { modelReply } from "./support/openai.mjs";
import { start } from "./support/process.mjs";

test("the model receives a progress warning after unavailable or duplicate webpage reads", { timeout: 55_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-web-progress-"));
  const database = join(directory, "state.sqlite");
  const store = new Store(database);
  const app = store.access.createApplication("Host", ["bots", "host-executions"]);
  const owner = store.access.createServicePrincipal("Host user", localOwnerId);
  const token = store.access.issueCredential(app.id, owner.id).token;
  const bot = store.createBot("Reader", "Check public sources.", owner.id, null, ["fetch_webpage", "web_search"]);
  store.close();

  const inputs = [];
  const paths = ["blocked-a", "blocked-b", "body", "body", "body", "past-budget"];
  const model = createServer(async (request, response) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    inputs.push(body.messages);
    const step = body.messages.filter(message => message.role === "tool").length;
    const message = paths[step] ? { role: "assistant", content: null, tool_calls: [{
      id: `read-${step}`, type: "function", function: { name: "fetch_webpage",
        arguments: JSON.stringify({ url: `https://example.net/${paths[step]}` }) },
    }] } : { role: "assistant", content: "Research finished." };
    modelReply(response, body, message, { id: `progress-${inputs.length}`, model: "fixture" });
  });
  await new Promise(resolve => model.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { model.closeAllConnections(); model.close(resolve); }));
  const gatewayUrl = `http://127.0.0.1:${model.address().port}/gateway/`;
  const workerToken = randomUUID();
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_PORT: "0", HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_MODEL: "fixture",
    HYPERBOT_MODEL_URL: gatewayUrl, HYPERBOT_MODEL_KEY: "fixture",
  }, "Hyperbot worker listening at ");

  const provider = {
    id: "fixture-search", version: "1", provides: [webSearchService],
    activate(host) {
      host.provide(webSearchService, { id: "fixture", async search() { return { status: "ok", sources: [] }; } });
    },
  };
  const pagePlugin = webSearchToolPlugin({ nativeReader: true, fetchedPages: 3 });
  const reader = { async readWebpage(url) {
    return url.endsWith("/body")
      ? { status: "ok", url, title: "Known evidence", text: "One distinct result.", truncated: false }
      : { status: "unavailable", url, reason: "http_status", httpStatus: 403, title: "", text: "", truncated: false };
  } };
  const webTools = { ...pagePlugin, activate(host) {
    return pagePlugin.activate({ ...host, get: service => service.id === agentServices.runtime.id ? reader : host.get(service) });
  } };
  const catalog = { id: "host-tools", version: "1" };
  const profile = trustedHostExecutionPlugin([{
    id: "host", version: "1", appId: app.id, userId: owner.id, botId: bot.id,
    submittedToolCatalogs: [catalog],
    modelRoutes: [{ id: "fixture", version: "1", mode: "execution", baseUrl: gatewayUrl, apiKey: "fixture" }],
  }]);
  const runtime = await activateHyperbotProfile({ database, profile: "minimal",
    worker: { url: worker.address, token: workerToken }, plugins: [profile, provider, webTools] });
  const api = createApi({ ...runtime.execution, modelCatalog: runtime.modelCatalog,
    token: randomUUID(), closeStoreOnClose: false, logger: false });
  api.addHook("onClose", () => runtime.host.close());
  t.after(async () => { await api.close(); await rm(directory, { recursive: true, force: true }); });
  const client = new HyperbotClient(await api.listen({ host: "127.0.0.1", port: 0 }), token);
  const execution = await client.submitHostExecution({ version: 1, externalId: "read-progress", input: "Check public sources.",
    modelRoute: "fixture", model: { id: "fixture", acceptsImages: false }, toolCatalog: catalog, tools: [],
    context: { revision: "fixture-v1", history: [] } });
  // Native webpage tool is granted on the Bot. The run exercises the actual host confirmation loop.
  const result = await client.waitForRun(execution.run.id, undefined, AbortSignal.timeout(25_000));
  assert.equal(result.output, "Research finished.", worker.diagnostics());
  assert.equal(inputs.length, 7);
  const lastReceipt = index => JSON.parse(inputs[index].findLast(message => message.role === "tool").content);
  const receipts = inputs.slice(1).map((_, index) => lastReceipt(index + 1));
  assert.deepEqual(receipts.map(receipt => receipt.status), [
    "unavailable", "unavailable", "ok", "ok", "ok", "retrieval_budget_exhausted",
  ]);
  assert.deepEqual(receipts.slice(0, 2).map(receipt => receipt.remainingPages), [2, 1]);
  assert.deepEqual(receipts.slice(2, 5).map(receipt => receipt.evidence.new), [1, 0, 0]);
  const warnings = inputs.map(messages => messages.filter(message => message.role === "user"
    && typeof message.content === "string" && message.content.includes("Hyperbot read progress:")).length);
  t.diagnostic(`model warnings per turn: ${JSON.stringify(warnings)}`);
  assert.deepEqual(warnings, [0, 0, 1, 1, 1, 2, 2]);
  assert.match(receipts[0].hyperbot_read_receipt, /read failed/);
  assert.match(receipts[5].hyperbot_read_receipt, /empty result/);
});

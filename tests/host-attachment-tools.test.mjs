import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { agentServices } from "../packages/core/dist/index.js";
import { trustedHostExecutionPlugin } from "../packages/execution/dist/index.js";
import { AttachmentTools } from "../packages/execution/dist/task-materials.js";
import { createApi } from "../packages/http/dist/index.js";
import { localOwnerId } from "../packages/persistence/dist/access.js";
import { Store } from "../packages/persistence/dist/store.js";
import { activateHyperbotProfile } from "../packages/platform/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { webSearchService, webSearchToolPlugin } from "../packages/web-search/dist/index.js";
import { modelReply } from "./support/openai.mjs";
import { start } from "./support/process.mjs";

test("hosted web runs offer the native reader before a tool creates an attachment", () => {
  const store = {
    tools: { enabled: () => new Set(["web_search"]), artifacts: () => [] },
    hostSubmittedTools: () => [{ name: "read_project_artifact" }],
    authorizedInputArtifacts: () => [],
  };
  const reader = new AttachmentTools(store, {});
  const scope = { botId: "bot", runId: "run" };
  assert.deepEqual(reader.definitions(scope), []);
  const hosted = reader.definitions({ ...scope, hostExecution: { toolCatalog: { id: "host-tools", version: "1" } } });
  assert.deepEqual(hosted.map(offer => offer.definition.name), ["read_artifact"]);
});

test("a submitted reader can claim read_artifact while a native reader handles the batch", { timeout: 30_000 },
  t => checkReaders(t, "read_artifact", "read_hyperbot_artifact"));

test("native batch attachments use read_artifact when the host names its project reader separately", { timeout: 30_000 },
  t => checkReaders(t, "read_project_artifact", "read_artifact"));

async function checkReaders(t, hostReader, nativeReader) {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-batch-resume-"));
  const database = join(directory, "state.sqlite");
  const store = new Store(database);
  const app = store.access.createApplication("Host", ["bots", "host-executions"]);
  const owner = store.access.createServicePrincipal("Host user", localOwnerId);
  const token = store.access.issueCredential(app.id, owner.id).token;
  const bot = store.createBot("Reader", "Use the given public sources.", owner.id, null, ["fetch_webpage", "web_search"]);
  store.close();

  const requests = [];
  let artifactId;
  const model = createServer(async (req, res) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    requests.push(body);
    const result = body.messages.filter(message => message.role === "tool").at(-1);
    const nth = requests.length;
    const call = (id, name, args) => ({ role: "assistant", content: null, tool_calls: [
      { id, type: "function", function: { name, arguments: JSON.stringify(args) } },
    ] });
    let reply;
    if (nth === 1) {
      reply = call("batch-read", "fetch_webpage", { urls: ["https://example.net/a", "https://example.net/b"] });
    } else if (nth === 2) {
      artifactId = result?.content.match(/^Artifact ID: ([a-f0-9-]{36})/)?.[1];
      reply = call("after-batch", "web_search", { queries: ["Find the next source"] });
    } else if (nth === 3) {
      reply = call("native-read", nativeReader, { artifact_id: artifactId });
    } else if (nth === 4) {
      reply = call("host-read", hostReader, { host_path: "report.md" });
    } else {
      reply = { role: "assistant", content: "Read both attachments." };
    }
    modelReply(res, body, reply, { id: randomUUID(), model: "fixture" });
  });
  await new Promise(resolve => model.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { model.closeAllConnections(); model.close(resolve); }));
  const gatewayUrl = `http://127.0.0.1:${model.address().port}/gateway/`;
  const workerToken = randomUUID();
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_PORT: "0", HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_MODEL: "fixture",
    HYPERBOT_MODEL_URL: gatewayUrl, HYPERBOT_MODEL_KEY: "fixture",
  }, "Hyperbot worker listening at ");

  const fixtures = {
    id: "batch-resume-search", version: "1", provides: [webSearchService],
    activate(host) {
      host.provide(webSearchService, { id: "fixture", async search() {
        return { status: "ok", sources: [{ url: "https://example.net/c", title: "Next", snippet: "One more page" }] };
      } });
    },
  };
  const pagePlugin = webSearchToolPlugin({ nativeReader: true });
  const reader = { async readWebpage(url) {
    return { status: "ok", url, title: "Fixture", text: "Web evidence", truncated: false };
  } };
  const webTools = { ...pagePlugin, activate(host) {
    return pagePlugin.activate({ ...host, get: (service) => service.id === agentServices.runtime.id ? reader : host.get(service) });
  } };
  const catalog = { id: "host-tools", version: "1" };
  const profile = trustedHostExecutionPlugin([{
    id: "host", version: "1", appId: app.id, userId: owner.id, botId: bot.id,
    submittedToolCatalogs: [catalog],
    modelRoutes: [{ id: "fixture", version: "1", mode: "execution", baseUrl: gatewayUrl, apiKey: "fixture" }],
  }]);
  const runtime = await activateHyperbotProfile({ database, profile: "minimal",
    worker: { url: worker.address, token: workerToken }, plugins: [profile, fixtures, webTools] });
  const api = createApi({ ...runtime.execution, modelCatalog: runtime.modelCatalog,
    token: randomUUID(), closeStoreOnClose: false, logger: false });
  api.addHook("onClose", () => runtime.host.close());
  t.after(async () => { await api.close(); await rm(directory, { recursive: true, force: true }); });
  const client = new HyperbotClient(await api.listen({ host: "127.0.0.1", port: 0 }), token);
  const execution = await client.submitHostExecution({ version: 1, externalId: "batch-continue", input: "Read two pages and keep going.",
    modelRoute: "fixture", model: { id: "fixture", acceptsImages: false }, toolCatalog: catalog,
    tools: [{ name: hostReader, description: "Read a host-only artifact.", parameters: {
      type: "object", properties: { host_path: { type: "string" } }, required: ["host_path"], additionalProperties: false,
    } }],
    context: { revision: "fixture-v1", history: [] } });
  let claimCount = 0;
  for await (const event of client.hostExecutionEvents(execution.externalId, 0, AbortSignal.timeout(12_000))) {
    if (event.type !== "tool.waiting") continue;
    assert.equal(event.wait.requiresClaim, true);
    const claimant = randomUUID();
    const claim = await client.claimHostTool(execution.externalId, event.wait.callId, claimant);
    assert.equal(claim.name, hostReader);
    assert.deepEqual(claim.parameters, { host_path: "report.md" });
    await client.resolveHostTool(execution.externalId, event.wait.callId, { claimant, ok: true, content: "Host-side report." });
    claimCount += 1;
  }
  const result = await client.waitForRun(execution.run.id, undefined, AbortSignal.timeout(12_000));
  assert.equal(result.state, "succeeded", worker.diagnostics());
  assert.equal(result.output, "Read both attachments.");
  assert.equal(claimCount, 1);
  assert.equal(requests.length, 5);
  assert.ok(artifactId);
  const outputFor = (id) => requests.at(-1).messages.find(message => message.role === "tool" && message.tool_call_id === id)?.content;
  assert.match(outputFor("native-read"), /Web evidence/);
  assert.equal(outputFor("host-read"), "Host-side report.");
  for (const body of requests.slice(0, 4)) {
    const names = body.tools.map(tool => tool.function.name);
    assert.equal(names.filter(name => name === hostReader).length, 1);
    assert.equal(names.filter(name => name === nativeReader).length, 1);
    if (nativeReader === "read_artifact") assert.ok(!names.includes("read_hyperbot_artifact"));
  }
}

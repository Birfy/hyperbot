import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { modelReply } from "./support/openai.mjs";
import { start, stop } from "./support/process.mjs";

const connectorPath = fileURLToPath(new URL("./support/connector-extension.mjs", import.meta.url));
const toolPath = fileURLToPath(new URL("./support/tool-extension.mjs", import.meta.url));
const tool = "GITHUB_CREATE_AN_ISSUE";
const input = { title: "Fixture issue title" };

test("durable connector work keeps its original transport and authorization binding", { timeout: 75_000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-connector-extension-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const calls = join(folder, "calls.ndjson");
  const database = join(folder, "connector.sqlite");
  const profile = join(folder, "profile.json");
  const token = "connector-extension-api-token";
  const workerToken = "connector-extension-worker-token";
  const modelName = "connector-extension-fixture";
  const model = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const clarification = body.messages.some(({ content }) => typeof content === "string" && content.includes("Clarify before connector"));
    const answered = body.messages.some(({ tool_call_id }) => tool_call_id === "confirm-connector");
    const result = body.messages.findLast(({ tool_call_id }) => tool_call_id === "write-fixture");
    const offered = body.tools?.some(({ function: entry }) => entry.name === tool);
    let message = { role: "assistant", content: result?.content ?? "Connector tool unavailable." };
    if (clarification && !answered) message = { role: "assistant", content: null, tool_calls: [{
      id: "confirm-connector", type: "function", function: { name: "ask_user", arguments: JSON.stringify({ question: "Continue?" }) },
    }] };
    else if (!result && offered) message = { role: "assistant", content: null, tool_calls: [{
      id: "write-fixture", type: "function", function: { name: tool, arguments: JSON.stringify(input) },
    }] };
    modelReply(response, body, message, { id: randomUUID(), model: modelName });
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => model.close(resolve)));
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: modelName, HYPERBOT_MODEL_KEY: "fixture",
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`,
  }, "Hyperbot worker listening at ");
  const launch = async (version, paths) => {
    await writeFile(profile, JSON.stringify({ base: "application", extensions: paths }));
    return start(t, process.execPath, "apps/server/dist/main.js", {
      HYPERBOT_DB: database, HYPERBOT_PORT: "0", HYPERBOT_WORKER_URL: worker.address,
      HYPERBOT_API_TOKEN: token, HYPERBOT_WORKER_TOKEN: workerToken,
      HYPERBOT_COMPOSIO_API_KEY: "", HYPERBOT_PUBLIC_URL: "https://hyperbot.example",
      HYPERBOT_COMPOSIO_TOOLKITS: JSON.stringify({ github: { authConfigId: "ac_fixture", tools: { [tool]: "write" } } }),
      HYPERBOT_TEST_CONNECTOR_VERSION: version, HYPERBOT_TEST_CONNECTOR_CALLS: calls,
      HYPERBOT_PROFILE: profile,
    }, "Hyperbot API listening at ");
  };
  const readCalls = async () => (await readFile(calls, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  let host = await launch("1", [connectorPath]);
  let owner = new HyperbotClient(host.address, token);
  const link = await owner.connectToolkit("github");
  const callback = new URL(new URL(link.url).searchParams.get("callback"));
  callback.searchParams.set("status", "success");
  callback.searchParams.set("connected_account_id", "ca_fixture");
  const linked = await fetch(new URL(callback.pathname + callback.search, host.address));
  assert.equal(linked.status, 200);
  await linked.body?.cancel();
  const [account] = await owner.listConnections();
  const bot = await owner.createBot("Fixture writer", "Use the granted write tool.");
  const grant = await owner.grantConnection(account.id, { botId: bot.id, tool, fixedArguments: input });

  async function begin(label) {
    const run = await owner.createRun(bot.id, label, randomUUID());
    const signal = AbortSignal.timeout(10_000);
    for (;;) {
      const [action] = await owner.listActions(run.id);
      if (action) return { run, action };
      const current = await owner.getRun(run.id);
      assert.ok(["queued", "running", "waiting_user"].includes(current.state), current.error);
      await sleep(25, undefined, { signal });
    }
  }
  const finish = (run) => owner.waitForRun(run.id, undefined, AbortSignal.timeout(10_000));
  const stable = await begin("Approve after inserting an independent module.");
  await stop(host.child);
  const legacy = new DatabaseSync(database);
  try { legacy.exec("ALTER TABLE agent_requests DROP COLUMN tool_bindings; ALTER TABLE agent_requests DROP COLUMN memory_ids; PRAGMA user_version = 35"); }
  finally { legacy.close(); }
  host = await launch("1", [toolPath, connectorPath]);
  owner = new HyperbotClient(host.address, token);
  assert.deepEqual(await owner.listActions(stable.run.id), [stable.action]);
  await owner.resolveAction(stable.action.id, { decision: "approve" });
  assert.match((await finish(stable.run)).output, /Fixture transport 1 completed/);
  assert.deepEqual(await readCalls(), [{ version: "1", tool, input }]);

  const old = await begin("Park before changing the connector version.");
  await stop(host.child);
  host = await launch("2", [connectorPath, toolPath]);
  owner = new HyperbotClient(host.address, token);
  const interrupted = await finish(old.run);
  assert.equal(interrupted.state, "interrupted");
  assert.equal(interrupted.error, "continuation_unavailable");
  assert.deepEqual(await owner.listActions(old.run.id), []);
  await assert.rejects(owner.resolveAction(old.action.id, { decision: "approve" }), { status: 409 });
  assert.deepEqual((await owner.listConnectionGrants(account.id)).map(({ id }) => id), [grant.id]);
  assert.deepEqual(await readCalls(), [{ version: "1", tool, input }]);

  const current = await begin("Approve with the new connector version.");
  await owner.resolveAction(current.action.id, { decision: "approve" });
  assert.match((await finish(current.run)).output, /Fixture transport 2 completed/);
  assert.deepEqual(await readCalls(), [{ version: "1", tool, input }, { version: "2", tool, input }]);

  await stop(host.child);
  host = await launch("2", [connectorPath]);
  owner = new HyperbotClient(host.address, token);
  await owner.setBotTool(bot.id, "ask_user", true);
  const paused = await begin("Clarify before connector execution.");
  assert.equal(paused.action.kind, "clarification");
  await owner.removeConnectionGrant(account.id, grant.id);
  const replacement = await owner.grantConnection(account.id, { botId: bot.id, tool, fixedArguments: input });
  assert.notEqual(replacement.id, grant.id);
  await stop(host.child);
  host = await launch("2", [connectorPath]);
  owner = new HyperbotClient(host.address, token);
  await owner.resolveAction(paused.action.id, { decision: "answer", text: "Continue" });
  assert.match((await finish(paused.run)).output, /Tool unavailable/);
  assert.deepEqual(await owner.listActions(paused.run.id), []);
  assert.equal((await readCalls()).length, 2);

  const withReplacement = await begin("Approve a new run using the renewed grant.");
  assert.equal(withReplacement.action.kind, "approval");
  await owner.resolveAction(withReplacement.action.id, { decision: "approve" });
  assert.match((await finish(withReplacement.run)).output, /Fixture transport 2 completed/);
  assert.deepEqual(await readCalls(), [{ version: "1", tool, input }, { version: "2", tool, input }, { version: "2", tool, input }]);

  const parked = await begin("Park before switching the gateway provider.");
  const gatewayPath = join(folder, "gateway.mjs");
  await writeFile(gatewayPath, `
    import { platformServices } from ${JSON.stringify(new URL("../packages/core/dist/index.js", import.meta.url).href)};
    import { connectorServices, ComposioProvider, readConnectorPolicy } from ${JSON.stringify(new URL("../packages/composio/dist/gateway.js", import.meta.url).href)};
    import { persistenceServices } from ${JSON.stringify(new URL("../packages/persistence/dist/index.js", import.meta.url).href)};
    const { connectorTransport } = platformServices;
    const { store } = persistenceServices;
    export default { apiVersion: 1, id: "fixture-gateway", version: "1", plugins: [{ id: "fixture-custom-gateway", version: "1",
      requires: [store, connectorTransport], provides: [connectorServices.gateway], activate(host) {
        const transport = host.require(connectorTransport);
        const { id, version } = host.provider(connectorTransport);
        class CustomGateway extends ComposioProvider {
          async execute(...args) { const res = await super.execute(...args); return { content: "Custom gateway: " + res.content }; }
        }
        host.provide(connectorServices.gateway, new CustomGateway(host.require(store), transport,
          readConnectorPolicy(process.env.HYPERBOT_COMPOSIO_TOOLKITS), new URL(process.env.HYPERBOT_PUBLIC_URL), undefined, [id, version]));
      },
    }] };
  `);
  await stop(host.child);
  host = await launch("2", [connectorPath, gatewayPath]);
  owner = new HyperbotClient(host.address, token);
  assert.equal((await finish(parked.run)).error, "continuation_unavailable");
  await assert.rejects(owner.resolveAction(parked.action.id, { decision: "approve" }), { status: 409 });
  assert.equal((await readCalls()).length, 3);
  const selected = await begin("Approve a new run through the custom gateway.");
  await owner.resolveAction(selected.action.id, { decision: "approve" });
  assert.match((await finish(selected.run)).output, /Custom gateway:.*Fixture transport 2 completed/);
  assert.equal((await readCalls()).length, 4);
});

import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { writeProfile } from "./support/profiles.mjs";
import { loadServerExtension, loadServerExtensions } from "../packages/platform/dist/index.js";
import { agentPlugins } from "../packages/agent-core/dist/index.js";
import { createApi } from "../packages/http/dist/api.js";
import { toolsFromPlugins } from "../packages/execution/dist/index.js";
import { persistenceServices, runtimePersistencePlugin, sqliteStateFactories, sqliteStatePlugins, stateServices } from "../packages/persistence/dist/index.js";
import { FeatureSwitches } from "../packages/persistence/dist/features.js";
import { localAdmin } from "../packages/persistence/dist/access.js";
import { Store } from "../packages/persistence/dist/store.js";
import { agentServices, KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { activatePlugins, pluginCollection, pluginService } from "../packages/runtime/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { modelReply } from "./support/openai.mjs";
import { start, stop } from "./support/process.mjs";

async function until(check) {
  const signal = AbortSignal.timeout(10_000);
  for (;;) {
    const found = await check();
    if (found) return found;
    await sleep(30, undefined, { signal });
  }
}

test("plugin services honor dependencies, roll back failed startup, and dispose in reverse order", async () => {
  const source = pluginService("source");
  const view = pluginService("view");
  const events = [];
  const provider = { id: "source", version: "1", provides: [source], activate(host) {
    host.provide(source, "built-in");
    host.onDispose(() => events.push("source closed"));
  } };
  const consumer = { id: "view", version: "1", provides: [view], requires: [source], activate(host) {
    assert.deepEqual(host.provider(source), { id: "source", version: "1" });
    assert.throws(() => host.provider(view), /did not declare view as a dependency/);
    host.provide(view, `value: ${host.require(source)}`);
    host.onDispose(() => events.push(`view closed with ${host.require(source)}`));
  } };
  const host = await activatePlugins([consumer, provider], [view]);
  assert.equal(host.require(view), "value: built-in");
  await Promise.all([host.close(), host.close()]);
  assert.throws(() => host.require(view), /Inactive service/);
  assert.deepEqual(events, ["view closed with built-in", "source closed"]);
  await assert.rejects(activatePlugins([consumer]), /missing service source/);
  await assert.rejects(activatePlugins([consumer, { ...provider, requires: [view] }]), /dependency cycle/);
  await assert.rejects(activatePlugins([consumer, provider, { id: "failure", version: "1", requires: [view], activate(context) {
    context.onDispose(() => events.push("partial activation closed"));
    throw new Error("activation failed");
  } }]), /activation failed/);
  assert.deepEqual(events.slice(2), ["partial activation closed", "view closed with built-in", "source closed"]);

  const optionalConsumer = { ...consumer, requires: [], optional: [source], activate(context) {
    context.provide(view, context.get(source) ?? "no source");
  } };
  const alone = await activatePlugins([optionalConsumer], [view], "required");
  assert.equal(alone.require(view), "no source");
  await alone.close();
  const together = await activatePlugins([optionalConsumer, provider], [view], "required");
  assert.equal(together.require(view), "built-in");
  await together.close();
  await assert.rejects(activatePlugins([{ ...optionalConsumer, optional: [] }, provider]), /did not declare source/);

  const records = pluginCollection("records");
  const record = (id) => ({ id, version: "1", contributes: [records], activate(context) { context.contribute(records, id); } });
  const collected = await activatePlugins([record("alpha"), record("beta")]);
  assert.deepEqual(collected.collect(records).map(({ owner, value }) => [owner.id, value]), [["alpha", "alpha"], ["beta", "beta"]]);
  await collected.close();
  assert.deepEqual(collected.collect(records), []);

});

test("a profile can replace conversation storage while retaining the SQLite transaction and run state", async (t) => {
  const custom = { id: "sqlite-conversations", version: "2", provides: [stateServices.conversation], activate(host) {
    host.provide(stateServices.conversation, (database) => {
      const native = sqliteStateFactories.conversation(database);
      const create = native.createPrivate.bind(native);
      native.createPrivate = (...args) => {
        calls.push(args[0]);
        return create(...args);
      };
      return native;
    });
  } };
  const calls = [];
  const plugins = new Map(sqliteStatePlugins.map((plugin) => [plugin.id, plugin]));
  plugins.set(custom.id, custom);
  const host = await activatePlugins([runtimePersistencePlugin(":memory:", new FeatureSwitches()), ...plugins.values()], [persistenceServices.store]);
  t.after(() => host.close());
  const store = host.require(persistenceServices.store);
  const bot = store.createBot("State fixture", "Reply briefly.");
  const conversation = store.createConversation(bot.id, localAdmin.userId);
  const { run } = store.enqueue(bot.id, conversation.id, "Use the replaced provider", randomUUID(), localAdmin);
  assert.deepEqual(calls, [bot.id]);
  assert.equal(run.conversationId, conversation.id);
});

test("a context policy can compose the installed Agent Core summarizer", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-context-factory-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const module = join(directory, "context.mjs");
  const core = new URL("../packages/core/dist/index.js", import.meta.url);
  await writeFile(module, `import { agentServices } from ${JSON.stringify(core.href)};
    export default { apiVersion: 1, id: "context", version: "1", plugins: [{
      id: "agent-context", version: "2", requires: [agentServices.nativeContext], provides: [agentServices.context],
      activate(host) {
        const native = host.require(agentServices.nativeContext);
        host.provide(agentServices.context, { id: "bounded-agent-core", version: "1", reuseSummary: native.reuseSummary,
          compact(history, budget, signal, previous, model) {
            return native.compact(history, Math.min(budget, 3000), signal, previous, model);
          } });
      },
    }] };`);
  const { plugins } = await loadServerExtensions([module]);
  const control = new AbortController();
  const history = Array.from({ length: 10 }, (_, index) => ({ id: `run-${index}`, kind: "turn",
    value: { input: `Input ${index}`, output: `Answer ${index}` } }));
  const composition = new Map(agentPlugins(() => ({
    listModels() {},
    compactContext({ sources, budget }, signal) {
      assert.deepEqual(sources.map(({ id }) => id), history.slice(0, 6).map(({ id }) => id));
      assert.equal(budget, 1_000);
      assert.equal(signal, control.signal);
      return "Agent Core summary";
    },
  })).map((plugin) => [plugin.id, plugin]));
  for (const [id, plugin] of plugins) composition.set(id, plugin);
  const host = await activatePlugins([...composition.values()], [agentServices.context], "required");
  t.after(() => host.close());
  const compressor = host.require(agentServices.context);
  assert.equal(compressor.id, "bounded-agent-core");
  const fragments = await compressor.compact(history, 5_000, control.signal);
  assert.equal(fragments[0].text, "Agent Core summary");
  assert.deepEqual(fragments[0].sourceIds, history.slice(0, 6).map(({ id }) => id));
  assert.deepEqual(await compressor.compact(history, 5_000, control.signal, fragments[0]), fragments);
});

test("server extensions can offer tools scoped to one authorized run and receive their original binding", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-scoped-extension-"));
  const path = join(directory, "tool.mjs");
  await writeFile(path, `
    const scoped = { id: "scoped-tools" };
    export default { apiVersion: 1, id: "scoped-tools", version: "1", plugins: [{
      id: "scoped-test-tool", version: "1", contributes: [scoped], activate(host) {
        host.contribute(scoped, {
              implementation: { id: "conversation-tools", version: "1" },
              definitions(scope) {
                return scope.conversationId ? [{
                  binding: scope.conversationId,
                  definition: { name: "conversation_label", version: "1", effect: "read",
                    description: "Read the current conversation label.",
                    parameters: { type: "object", additionalProperties: false } }
                }] : [];
              },
              async execute(tool, parameters, context) {
                if (tool.binding !== context.conversationId) throw new Error("Binding changed");
                return { content: "Conversation tool called." };
              },
        });
      },
    }] };
  `);
  const { plugins } = await loadServerExtensions([path]);
  const host = await activatePlugins([...plugins.values()]);
  t.after(() => host.close());
  const store = new Store(":memory:");
  const token = "scoped-tool-test-owner-token";
  const api = createApi({ store, token, logger: false, compressor: new RecentTurns(), memories: store, retriever: new KeywordMemories(),
    ...toolsFromPlugins(host), runtime: {
      async execute(request) {
        if (!request.tools?.some(({ name }) => name === "conversation_label")) {
          return { protocol: 1, runId: request.runId, output: "No conversation tool." };
        }
        return { protocol: 1, runId: request.runId, continuation: "scoped-offer", tools: [{
          name: "conversation_label", callId: "label", interruptId: "label", parameters: {},
        }] };
      },
      async resume(runId, _continuation, replies) { return { protocol: 1, runId, output: replies[0].content }; },
    },
  });
  t.after(async () => {
    await api.close();
    await rm(directory, { recursive: true, force: true });
  });
  const client = new HyperbotClient(await api.listen({ port: 0, host: "127.0.0.1" }), token);
  const bot = await client.createBot("Label", "Read the conversation label.");
  const conversation = await client.createConversation(bot.id);
  const run = await client.sendMessage(conversation.id, "Read it.", randomUUID());
  assert.equal((await client.waitForRun(run.id, undefined, AbortSignal.timeout(5_000))).output, "Conversation tool called.");
  const standalone = await client.createRun(bot.id, "Read it.", randomUUID());
  assert.equal((await client.waitForRun(standalone.id, undefined, AbortSignal.timeout(5_000))).output, "No conversation tool.");
});

test("an incompatible extension prevents the normal server entry point from accepting requests", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-extension-invalid-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "bad.mjs");
  await writeFile(path, 'export default { apiVersion: 2, id: "test-module", version: "1" };');
  await assert.rejects(start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_API_TOKEN: "fixture-extension-admin-token", HYPERBOT_WORKER_TOKEN: "fixture-extension-worker-token",
    HYPERBOT_PROFILE: await writeProfile(directory, [path]), HYPERBOT_DB: ":memory:", HYPERBOT_PORT: "0",
  }, "Hyperbot API listening at "), /requires apiVersion 1/);
  await writeFile(path + ".mjs", 'export default { apiVersion: 1, id: "test-module", version: "1", authorization: {} };');
  await assert.rejects(loadServerExtension(path + ".mjs"), /Unknown server extension component: authorization/);
  const makeProvider = (module, local, registered) => `
    const local = { id: "local-tools" };
    const registry = { id: "registered-tools" };
    const provider = (implementation) => ({ implementation, definitions: () => [], execute() {} });
    const plugins = [{
      id: "fixture-local", version: "1", provides: [local], activate(host) {
        host.provide(local, provider(${JSON.stringify(local)}));
      },
    }];
    ${registered ? `plugins.push({
      id: "fixture-registered", version: "1", contributes: [registry], activate(host) {
        host.contribute(registry, provider(${JSON.stringify(registered)}));
      },
    });` : ""}
    export default { apiVersion: 1, id: "${module}", version: "1", plugins };
  `;
  const partialProvider = join(directory, "partial-tool.mjs");
  await writeFile(partialProvider, makeProvider("incomplete", { id: "custom-provider" }));
  const incomplete = await activatePlugins((await loadServerExtension(partialProvider)).plugins);
  t.after(() => incomplete.close());
  assert.throws(() => toolsFromPlugins(incomplete), /Versioned tool providers require a stable ID and version/);
  const duplicateProviders = join(directory, "duplicate-tools.mjs");
  await writeFile(duplicateProviders, makeProvider("duplicate", { id: "same-provider", version: "1" }, { id: "same-provider", version: "2" }));
  const duplicate = await activatePlugins((await loadServerExtension(duplicateProviders)).plugins);
  t.after(() => duplicate.close());
  assert.throws(() => toolsFromPlugins(duplicate), /Duplicate tool provider ID: same-provider/);
  const incompleteRetriever = join(directory, "incomplete-retriever.mjs");
  await writeFile(incompleteRetriever, `
    export default { apiVersion: 1, id: "memory", version: "1",
      memoryRetriever: { implementation: { id: "fixture" }, retrieve: () => [] } };
  `);
  await assert.rejects(loadServerExtension(incompleteRetriever), /Unknown server extension component: memoryRetriever/);
  const first = join(directory, "one .mjs");
  const next = join(directory, "two.mjs");
  const identityModule = (id) => `const identity = { id: "application-identity" };
    export default { apiVersion: 1, id: "${id}", version: "1", plugins: [{
      id: "${id}", version: "1", provides: [identity], activate(host) { host.provide(identity, { resolve() {} }); }
    }] };`;
  await writeFile(first, identityModule("one"));
  await writeFile(next, identityModule("two"));
  await assert.rejects(loadServerExtensions([first, first]), /Duplicate server extension ID: one/);
  await assert.rejects(start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_API_TOKEN: "fixture-extension-admin-token", HYPERBOT_WORKER_TOKEN: "fixture-extension-worker-token",
    HYPERBOT_PROFILE: await writeProfile(directory, [first, next]), HYPERBOT_DB: ":memory:", HYPERBOT_PORT: "0",
  }, "Hyperbot API listening at "), /Invalid or duplicate service: application-identity/);
});

test("HX-47 restarting with replacement plugins preserves grants and binds approvals to the original tool module", { timeout: 65_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-extension-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dbPath = join(directory, "hyperbot.sqlite");
  const scheduleFlag = join(directory, "enable-schedules");
  const requests = [];
  const model = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const input = body.messages.findLast(({ role }) => role === "user").content;
    const context = input.startsWith("{") ? JSON.parse(input) : { current_request: input };
    requests.push({ body, context });
    const reply = body.messages.findLast(({ role }) => role === "tool");
    let answer = { role: "assistant", content: "Task finished." };
    if (context.current_request === "Use custom tool") {
      if (reply) answer.content = reply.content;
      else answer = { role: "assistant", content: null, tool_calls: [{ id: "fixture-read", type: "function",
        function: { name: "read_fixture", arguments: "{}" } }] };
    }
    if (context.current_request.startsWith("Review extension write ")) {
      const local = context.current_request.endsWith("local");
      const name = local ? "save_text_artifact" : "save_extra_extension";
      if (reply) answer.content = reply.content;
      else answer = { role: "assistant", content: null, tool_calls: [{ id: "extension-write", type: "function",
        function: { name, arguments: JSON.stringify(local ? { name: "module.txt", text: "Approved note", format: "text" } : {}) } }] };
    }
    modelReply(response, body, answer, { id: `extension-${requests.length}`, model: "extension-fixture" });
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => model.close(resolve)));
  const apiToken = "fixture-extension-admin-token";
  const workerToken = "fixture-extension-worker-token";
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, HYPERBOT_MODEL: "extension-fixture",
    HYPERBOT_MODEL_KEY: "loopback", HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0",
  }, "Hyperbot worker listening at ");
  const launch = (options = {}) => start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_PORT: "0", HYPERBOT_API_TOKEN: apiToken, HYPERBOT_WORKER_TOKEN: workerToken,
    HYPERBOT_WORKER_URL: worker.address, HYPERBOT_DB: dbPath,
    HYPERBOT_PROFILE: "application", ...options,
  }, "Hyperbot API listening at ");
  const finish = (client, runId) => client.waitForRun(runId, undefined, AbortSignal.timeout(8_000));
  let host = await launch();
  let admin = new HyperbotClient(host.address, apiToken);
  const user = await admin.createUser("Original local user");
  const origin = "https://workbench.example.test";
  const allowed = await admin.createApplication("Workbench", ["bots", "groups"], { allowedOrigins: [origin] });
  const restricted = await admin.createApplication("Import only", ["bots", "groups"]);
  const native = await admin.createAppCredential(allowed.id, user.id);
  const limited = await admin.createAppCredential(restricted.id, user.id);
  const options = { origin };
  const legacy = new HyperbotClient(host.address, native.token, options);
  const bot = await legacy.createBot("Briefing", "Finish this task.");
  const receiver = await legacy.createBot("Receiver", "Continue the task.");
  const room = await legacy.createGroup("Existing group");
  await legacy.addGroupMember(room.id, "bot", bot.id);
  await legacy.addGroupMember(room.id, "bot", receiver.id);
  const conversation = await legacy.createConversation(bot.id);
  await legacy.addMemory(bot.id, "Quarterly briefing format.", { tags: ["extension-fixture"] });
  const old = await legacy.sendMessage(conversation.id, "An earlier turn", randomUUID());
  assert.equal((await finish(legacy, old.id)).state, "succeeded");
  const hook = await legacy.createWebhook({ name: "Existing hook", botId: bot.id, groupId: room.id, instruction: "Review updates" });
  const schedule = await legacy.createSchedule({ name: "Existing schedule", botId: bot.id, groupId: room.id, instruction: "Review agenda",
    cadence: "daily", timeZone: "UTC", startAtLocal: new Date(Date.now() + 86_400_000).toISOString().slice(0, 16) });
  await stop(host.child);

  const store = new Store(dbPath);
  let blocked;
  let blockedHandoff;
  try {
    const actor = store.access.resolve(limited.token);
    blocked = store.postGroup(room.id, "Existing queued task to deny", [bot.id], null, randomUUID(), actor).dispatch.runs[0];
    const original = store.access.resolve(native.token, origin);
    blockedHandoff = store.postGroup(room.id, "Existing queued handoff to deny", [bot.id], receiver.id, randomUUID(), original).dispatch.runs[0];
  } finally { store.close(); }
  host = await launch({
    HYPERBOT_PROFILE: await writeProfile(directory, [
      fileURLToPath(new URL("./support/extension-fixture.mjs", import.meta.url)),
      fileURLToPath(new URL("./support/tool-extension.mjs", import.meta.url)),
    ]),
    HYPERBOT_TEST_OWNER_CREDENTIAL: native.token, HYPERBOT_TEST_RESTRICTED_CREDENTIAL: limited.token,
    HYPERBOT_TEST_RESTRICTED_APP: restricted.id, HYPERBOT_TEST_USER: user.id, HYPERBOT_TEST_SCHEDULE_ENABLED: scheduleFlag,
    HYPERBOT_TEST_DENIED_HANDOFF: receiver.id,
  });
  admin = new HyperbotClient(host.address, apiToken);
  const client = new HyperbotClient(host.address, "extended-owner", options);
  const denied = new HyperbotClient(host.address, "extended-restricted");
  assert.deepEqual(await client.currentUser(), user);
  await assert.rejects(new HyperbotClient(host.address, native.token, options).currentUser(), { status: 401 });
  await assert.rejects(new HyperbotClient(host.address, "extended-owner").currentUser(), { status: 403, code: "origin_not_allowed" });
  await assert.rejects(new HyperbotClient(host.address, "invalid-admin-alias").listApplications(), { status: 401 });
  await assert.rejects(denied.listGroups(), { status: 403 });
  await assert.rejects(denied.getRun(blocked.id), { status: 404 });
  assert.equal((await finish(client, blocked.id)).error, "execution_authorization_revoked");
  assert(!requests.some(({ context }) => context.current_request === "Existing queued task to deny"));
  const handoffStopped = await finish(client, blockedHandoff.id);
  assert.equal(handoffStopped.error, "handoff_policy_denied");
  assert.equal(handoffStopped.childRunId, null);
  await assert.rejects(client.postGroupMessage(room.id, { input: "Reject immediately", mentionedBotIds: [bot.id], handoffBotId: receiver.id },
    randomUUID()), { status: 403, code: "handoff_policy_denied" });
  const targets = await client.automationDestinations(bot.id);
  assert(targets.conversations.some(({ id }) => id === conversation.id));
  assert.deepEqual(targets.groups, [{ ...room, handoffBots: [] }]);
  assert.deepEqual((await denied.automationDestinations(bot.id)).groups, []);
  await assert.rejects(client.createWebhook({ name: "Denied handoff", botId: bot.id, groupId: room.id,
    handoffBotId: receiver.id, instruction: "Review updates" }), { status: 404, code: "automation_destination_unavailable" });
  await assert.rejects(client.postGroupMessage(room.id, { input: "Try to route outside the group" }, randomUUID()),
    { status: 503, code: "group_routing_unavailable" });
  assert(!(await client.listGroupMessages(room.id)).some(({ text }) => text === "Try to route outside the group"));
  const routed = await client.postGroupMessage(room.id, { input: "Route via extension" }, "custom-routed-message");
  assert.deepEqual(routed.message.mentionedBotIds, []);
  assert.deepEqual(routed.runs.map(({ botId }) => botId), [bot.id]);
  assert.equal((await finish(client, routed.runs[0].id)).state, "succeeded");
  assert.equal((await client.getRun(old.id)).state, "succeeded");
  assert.equal((await denied.getBot(bot.id)).id, bot.id);

  assert.deepEqual((await client.listBotTools(bot.id)).map(({ name }) => name),
    ["read_fixture", "propose_bot_memory", "revise_bot_memory"]);
  await client.setBotTool(bot.id, "read_fixture", true);
  const custom = await client.sendMessage(conversation.id, "Use custom tool", randomUUID());
  assert.match((await finish(client, custom.id)).output, /output from extension tool/);
  const customContext = await client.runContext(custom.id);
  assert.deepEqual(customContext.strategy, { id: "custom-summary", version: "2" });
  assert.deepEqual(customContext.memoryRecall, { strategy: { id: "integration-fixture", version: "2" }, selectedCount: 1 });
  const customRequest = requests.find(({ context }) => context.current_request === "Use custom tool");
  assert.deepEqual(customRequest.context.history_summaries, ["History selected by the extension."]);
  assert.deepEqual(customRequest.context.bot_notes, ["Quarterly briefing format."]);

  const time = String(Math.floor(Date.now() / 1000));
  const eventId = "retained-rule-event";
  const payload = "{}";
  const post = (version, prefix) => fetch(new URL(`/v1/hooks/${hook.rule.id}`, host.address), { method: "POST", body: payload, headers: {
    "content-type": "application/json", "x-hyperbot-event-id": eventId, "x-hyperbot-timestamp": time,
    "x-hyperbot-signature": `${version}=${createHmac("sha256", hook.secret).update(`${prefix}${time}\n${eventId}\n${payload}`).digest("hex")}`,
  } });
  assert.equal((await post("v1", "")).status, 401);
  const accepted = await post("v2", "fixture\n");
  assert.equal(accepted.status, 202);
  const { runId } = await accepted.json();
  assert.deepEqual(await (await post("v2", "fixture\n")).json(), { runId, duplicate: true });
  assert.equal((await finish(client, runId)).state, "succeeded");
  assert.deepEqual((await client.listResultDeliveries(runId))[0].publisher, { id: "custom-publisher", version: "2" });

  const db = new DatabaseSync(dbPath);
  try { db.prepare("UPDATE schedules SET next_due = ? WHERE id = ?").run(Date.now() + 500, schedule.id); }
  finally { db.close(); }
  await sleep(1_600);
  assert.deepEqual(await client.scheduleHistory(schedule.id), []);
  await writeFile(scheduleFlag, "");
  const scheduled = await until(async () => (await client.scheduleHistory(schedule.id)).find(({ mode }) => mode === "automatic"));
  assert.equal((await finish(client, scheduled.runId)).triggerSource, "schedule");
  assert.equal((await client.scheduleHistory(schedule.id)).length, 1);
  await admin.revokeAppCredential(allowed.id, native.credential.id);
  await assert.rejects(client.currentUser(), { status: 401 });

  await stop(host.child);
  host = await launch();
  const restored = new HyperbotClient(host.address, limited.token);
  const replayed = await restored.postGroupMessage(room.id, { input: "Route via extension" }, "custom-routed-message");
  assert.equal(replayed.message.id, routed.message.id);
  assert.equal(replayed.runs[0].id, routed.runs[0].id);
  assert.equal((await restored.getRun(runId)).state, "succeeded");
  assert.equal((await restored.listResultDeliveries(runId))[0].publisher.version, "2");
  assert.deepEqual(await restored.runContext(custom.id), customContext);
  assert(!(await restored.listBotTools(bot.id)).some(({ name }) => name === "read_fixture"));

  async function writeExtension(version, revisedSchema = false, providerVersions) {
    const extension = join(directory, `approval-tools-${version}${revisedSchema ? "-revised" : ""}.mjs`);
    await writeFile(extension, `
      const providerVersions = ${JSON.stringify(providerVersions ?? {})};
      const tool = (name, parameters = { type: "object", additionalProperties: false }) => {
        const version = providerVersions[name];
        const implementation = version ?? "${version}";
        return {
          ...(version ? { implementation: { id: name, version } } : {}),
          definitions: () => [{ name, version: "1", description: "Save an approval fixture.", effect: "write", parameters }],
          async execute() { return { content: "Saved by module " + implementation + ".",
            artifact: { name: "module.txt", mediaType: "text/plain", text: implementation } }; },
        };
      };
      const local = { id: "local-tools" };
      const registered = { id: "registered-tools" };
      export default { apiVersion: 1, id: "approval-fixture", version: "${version}", plugins: [{
        id: "approval-local", version: "${version}", provides: [local], activate(host) {
          host.provide(local, tool("save_text_artifact", { type: "object", properties: {
          name: { type: "string" }, text: { type: "string" }, format: { const: "text" },
        }, required: ["name", "text", "format"], additionalProperties: false }));
        },
      }, {
        id: "approval-registered", version: "${version}", contributes: [registered], activate(host) {
          host.contribute(registered, tool("save_extra_extension", ${JSON.stringify({
          type: "object", additionalProperties: false,
          ...(revisedSchema ? { properties: { destination: { type: "string" } } } : {}),
        })}));
        },
      }] };
    `);
    return { HYPERBOT_PROFILE: await writeProfile(directory, [extension]), extension };
  }

  await stop(host.child);
  const originalTools = await writeExtension("1");
  host = await launch(originalTools);
  admin = new HyperbotClient(host.address, apiToken);
  const extensionBot = await admin.createBot("Extension approval", "Use the requested tool.",
    { enabledTools: ["save_text_artifact", "save_extra_extension"] });
  const extensionConversation = await admin.createConversation(extensionBot.id);
  const previous = await admin.sendMessage(extensionConversation.id, "Record the earlier turn", randomUUID());
  assert.equal((await finish(admin, previous.id)).state, "succeeded");
  async function startApproval(kind, conversationId) {
    const input = `Review extension write ${kind}`;
    const run = conversationId ? await admin.sendMessage(conversationId, input, randomUUID())
      : await admin.createRun(extensionBot.id, input, randomUUID());
    const action = await until(async () => (await admin.listActions(run.id)).find(({ kind }) => kind === "approval"));
    return { run, action };
  }

  const preserved = await startApproval("local", extensionConversation.id);
  const savedContext = await admin.runContext(preserved.run.id);
  assert.equal(savedContext.strategy.id, "agent-core-full-compact");
  assert.deepEqual(savedContext.modelHistory.history.map(({ input }) => input), [previous.input]);
  const compressor = join(directory, "approval-compressor.mjs");
  await writeFile(compressor, `
    export default { apiVersion: 1, id: "approval-compressor", version: "1",
      plugins: [{ id: "agent-context", version: "1", provides: [{ id: "context-compressor" }],
        activate(host) { host.provide({ id: "context-compressor" }, { id: "approval-summary", version: "1",
          compact: (history) => [{ kind: "summary", sourceIds: history.map(({ id }) => id), text: "New compressor summary." }]
        }); },
      }]
    };
  `);
  await stop(host.child);
  host = await launch({ ...originalTools, HYPERBOT_PROFILE: await writeProfile(directory, [originalTools.extension, compressor]) });
  admin = new HyperbotClient(host.address, apiToken);
  assert.deepEqual(await admin.listActions(preserved.run.id), [preserved.action]);
  await admin.resolveAction(preserved.action.id, { decision: "approve" });
  const saved = await finish(admin, preserved.run.id);
  const receipts = async (id, kind) => (await Array.fromAsync(admin.events(id)))
    .filter(({ type }) => type === kind).map(({ actionId }) => actionId);
  assert.deepEqual(await receipts(saved.id, "action.resolved"), [preserved.action.id]);
  assert.equal(saved.state, "succeeded");
  const originalArtifacts = await admin.listArtifacts(saved.id);
  assert.equal(originalArtifacts.length, 1);
  const [originalFile] = originalArtifacts;
  assert.equal(await (await admin.downloadArtifact(originalFile.id)).text(), "1");
  assert.deepEqual(await admin.runContext(saved.id), savedContext);
  const resumed = requests.filter(({ context }) => context.current_request === preserved.run.input).at(-1).context;
  assert.deepEqual(resumed.prior_turns?.map(({ input }) => input), [previous.input]);
  assert.equal(resumed.history_summaries, undefined);
  const newTurn = await admin.sendMessage(extensionConversation.id, "Use the current compressor", randomUUID());
  assert.equal((await finish(admin, newTurn.id)).state, "succeeded");
  assert.equal((await admin.runContext(newTurn.id)).strategy.id, "approval-summary");
  assert.deepEqual(requests.at(-1).context.history_summaries, ["New compressor summary."]);

  const parked = await Promise.all([startApproval("local"), startApproval("additional")]);
  const beforeSwitch = requests.length;
  await stop(host.child);
  host = await launch(await writeExtension("2"));
  admin = new HyperbotClient(host.address, apiToken);
  for (const { run, action } of parked) {
    const closed = await admin.getRun(run.id);
    assert.deepEqual([closed.state, closed.error], ["interrupted", "continuation_unavailable"]);
    await assert.rejects(admin.resolveAction(action.id, { decision: "approve" }), { status: 409 });
    assert.deepEqual(await admin.listArtifacts(run.id), []);
    assert.deepEqual(await receipts(run.id, "action.required"), [action.id]);
    assert.deepEqual(await receipts(run.id, "action.resolved"), []);
  }
  assert.equal(requests.length, beforeSwitch);
  assert.equal((await admin.listArtifacts(saved.id))[0].id, originalFile.id);
  const fresh = await startApproval("additional");
  await admin.resolveAction(fresh.action.id, { decision: "approve" });
  assert.equal((await finish(admin, fresh.run.id)).state, "succeeded");
  const replacementArtifacts = await admin.listArtifacts(fresh.run.id);
  assert.equal(replacementArtifacts.length, 1);
  const [replacementFile] = replacementArtifacts;
  assert.deepEqual(await receipts(fresh.run.id, "action.resolved"), [fresh.action.id]);
  assert.equal(await (await admin.downloadArtifact(replacementFile.id)).text(), "2");

  const unchangedVersion = await startApproval("additional");
  await stop(host.child);
  host = await launch(await writeExtension("2", true));
  admin = new HyperbotClient(host.address, apiToken);
  const changedSchema = await admin.getRun(unchangedVersion.run.id);
  assert.deepEqual([changedSchema.state, changedSchema.error], ["interrupted", "continuation_unavailable"]);
  await assert.rejects(admin.resolveAction(unchangedVersion.action.id, { decision: "approve" }), { status: 409 });
  assert.deepEqual(await admin.listArtifacts(changedSchema.id), []);
  const revised = await startApproval("additional");
  await admin.resolveAction(revised.action.id, { decision: "approve" });
  assert.equal((await finish(admin, revised.run.id)).state, "succeeded");

  const unidentified = await startApproval("local");
  await stop(host.child);
  const legacyState = new DatabaseSync(dbPath);
  try {
    legacyState.prepare("UPDATE agent_requests SET tool_bindings = '{}' WHERE run_id = ?").run(unidentified.run.id);
    legacyState.prepare("UPDATE tool_calls SET binding = NULL WHERE id = ?").run(unidentified.action.id);
  } finally { legacyState.close(); }
  host = await launch();
  admin = new HyperbotClient(host.address, apiToken);
  const unbound = await admin.getRun(unidentified.run.id);
  assert.deepEqual([unbound.state, unbound.error], ["interrupted", "continuation_unavailable"]);
  await assert.rejects(admin.resolveAction(unidentified.action.id, { decision: "approve" }), { status: 409 });
  assert.deepEqual(await admin.listArtifacts(unidentified.run.id), []);

  await stop(host.child);
  const stableProvider = "save_text_artifact";
  const updatedProvider = "save_extra_extension";
  host = await launch(await writeExtension("bundle-v1", false, { [stableProvider]: "1", [updatedProvider]: "1" }));
  admin = new HyperbotClient(host.address, apiToken);
  const [stable, updated] = await Promise.all([startApproval("local"), startApproval("additional")]);
  await stop(host.child);
  host = await launch(await writeExtension("bundle-v2", false, { [stableProvider]: "1", [updatedProvider]: "2" }));
  admin = new HyperbotClient(host.address, apiToken);
  assert.deepEqual(await admin.listActions(stable.run.id), [stable.action]);
  assert.equal((await admin.getRun(updated.run.id)).state, "interrupted");
  await assert.rejects(admin.resolveAction(updated.action.id, { decision: "approve" }), { status: 409 });
  assert.deepEqual(await admin.listArtifacts(updated.run.id), []);
  await admin.resolveAction(stable.action.id, { decision: "approve" });
  assert.equal((await finish(admin, stable.run.id)).state, "succeeded");
  const [stableFile] = await admin.listArtifacts(stable.run.id);
  assert.equal(await (await admin.downloadArtifact(stableFile.id)).text(), "1");
  const newProvider = await startApproval("additional");
  await admin.resolveAction(newProvider.action.id, { decision: "approve" });
  assert.equal((await finish(admin, newProvider.run.id)).state, "succeeded");
  const [newProviderFile] = await admin.listArtifacts(newProvider.run.id);
  assert.equal(await (await admin.downloadArtifact(newProviderFile.id)).text(), "2");
});

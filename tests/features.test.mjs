import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { createApi } from "../packages/http/dist/api.js";
import { FeatureSwitches } from "../packages/persistence/dist/features.js";
import { Store } from "../packages/persistence/dist/store.js";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";

function signedDelivery(origin, { secret, rule }, id) {
  const body = "{}";
  const timestamp = String(Math.floor(Date.now() / 1_000));
  const signature = createHmac("sha256", secret).update(`${timestamp}\n${id}\n${body}`).digest("hex");
  return fetch(new URL(`/v1/hooks/${rule.id}`, origin), {
    method: "POST", headers: { "content-type": "application/json", "x-hyperbot-event-id": id,
      "x-hyperbot-timestamp": timestamp, "x-hyperbot-signature": `v1=${signature}` }, body,
  });
}

test("deployment switches isolate optional capabilities and preserve persisted rules and identities", { timeout: 25_000 }, async (t) => {
  assert.throws(() => new FeatureSwitches("webhooks,wrong-flag"), /Unknown optional feature: wrong-flag/);
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-features-"));
  const path = join(folder, "base.sqlite");
  const token = "feature-switch-owner-credential";
  const requests = [];
  let now = Date.parse("2027-01-07T00:00Z");
  let workerReady = true;
  let app;
  t.after(async () => {
    try { await app?.close(); } finally { await rm(folder, { recursive: true, force: true }); }
  });
  async function boot(disabled, optional = {}) {
    await app?.close();
    const store = new Store(path, new FeatureSwitches(disabled));
    app = createApi({
      token, store, memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns(),
      clock: () => now, schedulePollMs: 15,
      runtime: {
        async workerId() { return workerReady ? "feature-worker" : null; },
        async execute(request) {
          requests.push(request);
          return { protocol: 1, runId: request.runId, output: `reply to ${request.input}` };
        },
      },
      ...optional,
    });
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    return { origin, client: new HyperbotClient(origin, token) };
  }
  const unavailable = (feature) => ({ status: 503, code: "capability_unavailable", feature });
  const end = (client, id) => client.waitForRun(id, undefined, AbortSignal.timeout(5_000));
  const finish = async (client, run) => {
    const final = await end(client, run.id);
    assert.equal(final.state, "succeeded");
    return final;
  };

  const enabled = await boot("");
  let client = enabled.client;
  const bot = await client.createBot("Scout", "Research and write responses");
  const writer = await client.createBot("Writer", "Prepare the report");
  const computer = await client.botComputer(bot.id);
  const conversation = await client.createConversation(bot.id);
  await finish(client, await client.sendMessage(conversation.id, "Earlier private message", randomUUID()));
  const memory = await client.addMemory(bot.id, "Retained user preference", { pinned: true });
  await client.setBotTool(bot.id, "ask_user", true);
  const group = await client.createGroup("Updates");
  await client.addGroupMember(group.id, "bot", bot.id);
  await client.addGroupMember(group.id, "bot", writer.id);
  const directHook = await client.createWebhook({ name: "Direct webhook", botId: bot.id, instruction: "Direct event" });
  const groupHook = await client.createWebhook({ name: "Group webhook", botId: bot.id, groupId: group.id,
    handoffBotId: writer.id, instruction: "Group event" });
  const scheduleSpec = { botId: bot.id, instruction: "Scheduled report", startAtLocal: "2027-01-07T00:01", timeZone: "UTC", cadence: "daily" };
  const directSchedule = await client.createSchedule({ ...scheduleSpec, name: "Direct schedule" });
  const groupSchedule = await client.createSchedule({ ...scheduleSpec, name: "Group schedule", groupId: group.id, handoffBotId: writer.id });
  workerReady = false;
  const [queuedGroup] = (await client.postGroupMessage(group.id, { input: "Queued group message", mentionedBotIds: [bot.id] }, randomUUID())).runs;
  const delivery = await signedDelivery(enabled.origin, directHook, "accepted-before-switch");
  assert.equal(delivery.status, 202);
  const { runId: acceptedWebhook } = await delivery.json();
  assert.equal((await client.getRun(acceptedWebhook)).state, "queued");

  const reduced = await boot("group-chat, webhooks, bot-memory, desktop-cua, context-history, local-tools, app-connections", {
    computers: { initialize() { assert.fail("Disabled desktop backend was initialized"); } },
    connector: { get webhookSecret() { assert.fail("Disabled connector was initialized"); } },
  });
  client = reduced.client;
  const reducedCapabilities = await client.capabilities();
  const features = new Set(reducedCapabilities.features);
  assert(!reducedCapabilities.botTools.includes("ask_user"));
  await assert.rejects(client.createBot("Unavailable preset", "This Bot must not exist.", { enabledTools: ["ask_user"] }),
    { status: 400, code: "invalid_bot_tools" });
  for (const feature of ["group-chat", "bot-handoff", "handoff-retry", "webhooks", "bot-memory", "desktop-cua",
    "context-history", "local-tools", "app-connections", "connector-triggers"]) {
    assert(!features.has(feature), feature);
  }
  for (const feature of ["direct-runs", "private-conversations", "bot-computer", "schedules", "run-events"]) {
    assert(features.has(feature), feature);
  }
  await assert.rejects(client.listGroups(), unavailable("group-chat"));
  await assert.rejects(client.listWebhooks(), unavailable("webhooks"));
  await assert.rejects(client.createAutomation("webhook", {}), unavailable("webhooks"));
  await assert.rejects(client.listMemories(bot.id), unavailable("bot-memory"));
  await assert.rejects(client.wakeComputer(bot.id), unavailable("desktop-cua"));
  await assert.rejects(client.listConnections(), unavailable("app-connections"));
  await assert.rejects(client.listConnectorTriggers(), unavailable("connector-triggers"));
  await assert.rejects(client.createAutomation("composio", {}), unavailable("connector-triggers"));
  assert.deepEqual(await client.listBotTools(bot.id), []);
  assert.deepEqual(await client.botComputer(bot.id), computer);
  assert.equal((await fetch(new URL("/v1/groups", reduced.origin))).status, 401);
  const rejectedHook = await signedDelivery(reduced.origin, directHook, "disabled");
  assert.equal(rejectedHook.status, 503);
  assert.deepEqual(await rejectedHook.json(), { error: "capability_unavailable", feature: "webhooks" });
  assert.equal((await client.getRun(acceptedWebhook)).state, "queued");
  const interrupted = await client.getRun(queuedGroup.id);
  assert.deepEqual([interrupted.state, interrupted.error], ["interrupted", "group_chat_unavailable"]);
  workerReady = true;
  await assert.rejects(client.runScheduleNow(groupSchedule.id, randomUUID()), unavailable("group-chat"));
  const issued = await client.runScheduleNow(directSchedule.id, "manual-while-limited");
  assert.equal((await end(client, issued.runId)).state, "succeeded");
  assert.equal((await end(client, acceptedWebhook)).state, "succeeded");
  now += 60_000;
  const deadline = AbortSignal.timeout(5_000);
  let groupHistory;
  while (!(groupHistory = await client.scheduleHistory(groupSchedule.id)).length) {
    await sleep(25, undefined, { signal: deadline });
  }
  assert.deepEqual(groupHistory.map(({ status, runId }) => [status, runId]), [["capability_unavailable", null]]);
  const current = await finish(client, await client.sendMessage(conversation.id, "New private message", randomUUID()));
  const execution = requests.find(({ runId }) => runId === current.id);
  assert.deepEqual([execution.history, execution.memories], [[], []]);
  const events = await Array.fromAsync(client.events(current.id));
  assert.equal(events.at(-1).state, "succeeded");
  assert.deepEqual(await Array.fromAsync(client.events(current.id, events.at(-2).id)), [events.at(-1)]);
  assert.equal((await finish(client, await client.sendMessage(conversation.id, "Remember: new preference", randomUUID()))).output, "This deployment has disabled Bot memory.");

  let sourcePolls = 0;
  const alternative = await boot("bot-handoff,schedules,connector-triggers", {
    scheduleSource: { due() { sourcePolls++; return []; } },
    connector: {
      webhookSecret: "fixture-connector-secret",
      toolkits: () => [{ slug: "github", tools: ["GITHUB_GET_A_REPOSITORY"], triggers: [] }],
      definitions: () => [],
    },
  });
  client = alternative.client;
  await assert.rejects(client.listSchedules(), unavailable("schedules"));
  await assert.rejects(client.listConnectorTriggers(), unavailable("connector-triggers"));
  assert.deepEqual(await client.connectorToolkits(), [{ slug: "github", tools: ["GITHUB_GET_A_REPOSITORY"], triggers: [] }]);
  await assert.rejects(client.postGroupMessage(group.id, {
    input: "Reject this handoff", mentionedBotIds: [bot.id], handoffBotId: writer.id,
  }, randomUUID()), unavailable("bot-handoff"));
  const blockedHook = await signedDelivery(alternative.origin, groupHook, "reuse-after-enable");
  assert.equal(blockedHook.status, 503);
  assert.deepEqual(await blockedHook.json(), { error: "capability_unavailable", feature: "bot-handoff" });
  const plainGroup = await client.postGroupMessage(group.id, { input: "Ordinary group message", mentionedBotIds: [bot.id] }, randomUUID());
  await finish(client, plainGroup.runs[0]);
  const remembered = await finish(client, await client.sendMessage(conversation.id, "Check restored context", randomUUID()));
  const restored = requests.find(({ runId }) => runId === remembered.id);
  assert.deepEqual(restored.memories, [memory.text]);
  assert(restored.history.some(({ input }) => input === "Earlier private message"));
  assert((await client.listBotTools(bot.id)).some(({ name, enabled: on }) => name === "ask_user" && on));
  assert.deepEqual((await client.listMemories(bot.id)).map(({ id }) => id), [memory.id]);
  assert.equal(sourcePolls, 0);

  const full = await boot("");
  client = full.client;
  assert.deepEqual(await client.botComputer(bot.id), computer);
  assert((await client.listSchedules()).some(({ id }) => id === groupSchedule.id));
  const prior = await signedDelivery(full.origin, directHook, "accepted-before-switch");
  assert.equal(prior.status, 200);
  assert.deepEqual(await prior.json(), { runId: acceptedWebhook, duplicate: true });
  const retriedHook = await signedDelivery(full.origin, groupHook, "reuse-after-enable");
  assert.equal(retriedHook.status, 202);
  const final = await end(client, (await retriedHook.json()).runId);
  assert.equal(final.state, "succeeded");
  assert(final.childRunId);
});

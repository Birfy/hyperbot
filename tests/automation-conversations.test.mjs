import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { createApi } from "../packages/http/dist/api.js";
import { localAdmin } from "../packages/persistence/dist/access.js";
import { WorkerRuntime } from "../packages/agent-core/dist/index.js";
import { Store } from "../packages/persistence/dist/store.js";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { modelReply } from "./support/openai.mjs";
import { revertApplicationCredentials } from "./support/legacy-db.mjs";
import { start } from "./support/process.mjs";

function deliver(origin, { rule, secret }, eventId, payload) {
  const body = JSON.stringify(payload);
  const time = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", secret).update(`${time}\n${eventId}\n${body}`).digest("hex");
  return fetch(new URL(`/v1/hooks/${rule.id}`, origin), {
    method: "POST", body, headers: { "content-type": "application/json", "x-hyperbot-event-id": eventId,
      "x-hyperbot-timestamp": time, "x-hyperbot-signature": `v1=${signature}` },
  });
}

test("scheduled and signed events return to the selected private conversation through Agent Core", { timeout: 35_000 }, async (t) => {
  const requests = [];
  let restoreReadWorkflow = false;
  let holdDiscard = false;
  const discarding = Promise.withResolvers();
  const releaseDiscard = Promise.withResolvers();
  const beforeRevocation = Promise.withResolvers();
  const release = Promise.withResolvers();
  const model = createServer(async (request, response) => {
    const pieces = [];
    for await (const piece of request) pieces.push(piece);
    const body = JSON.parse(Buffer.concat(pieces));
    const input = body.messages.findLast(({ role }) => role === "user").content;
    const context = input.startsWith("{") ? JSON.parse(input) : { current_request: input };
    requests.push({ body, context });
    if (context.current_request === "Retry after reading") {
      if (!body.messages.some(({ role }) => role === "tool")) {
        modelReply(response, body, { role: "assistant", content: null, tool_calls: [{
          id: "repeated-read-id", type: "function", function: { name: "get_utc_time", arguments: "{}" },
        }] }, { model: "automation-fixture", id: `read-${requests.length}` });
        return;
      }
      if (!restoreReadWorkflow) {
        response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
          error: { type: "invalid_request_error", message: "fixture failed after a successful read" },
        }));
        return;
      }
    }
    if (context.current_request === "Grant changes during execution") {
      beforeRevocation.resolve();
      await release.promise;
    }
    modelReply(response, body, { role: "assistant", content: "The conversation task is complete." },
      { model: "automation-fixture", id: `automation-${requests.length}` });
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    release.resolve();
    releaseDiscard.resolve();
    return new Promise((resolve) => model.close(resolve));
  });
  const workerToken = "automation-private-worker-token";
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: "automation-fixture",
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, HYPERBOT_MODEL_KEY: "loopback-fixture",
  }, "Hyperbot worker listening at ");
  const token = "automation-private-admin-token";
  const store = new Store(":memory:");
  let now = Date.parse("2027-03-05T00:00:00Z");
  const runtime = new WorkerRuntime(new URL(worker.address), workerToken);
  const discard = runtime.discard.bind(runtime);
  runtime.discard = async (...args) => {
    if (holdDiscard) {
      discarding.resolve();
      await releaseDiscard.promise;
    }
    return discard(...args);
  };
  const server = createApi({
    store, token, clock: () => now, schedulePollMs: 20, runtime,
    memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories(),
  });
  t.after(() => server.close());
  const address = await server.listen({ host: "127.0.0.1", port: 0 });
  const admin = new HyperbotClient(address, token);
  const user = await admin.createUser("Owner");
  const observer = await admin.createUser("Other user");
  const invocationApp = await admin.createApplication("Automations", ["bots"]);
  const workspaceApp = await admin.createApplication("Other client", ["bots"]);
  const owner = new HyperbotClient(address, await admin.issueAppCredential(invocationApp.id, user.id));
  const sameUser = new HyperbotClient(address, await admin.issueAppCredential(workspaceApp.id, user.id));
  const otherUser = new HyperbotClient(address, await admin.issueAppCredential(workspaceApp.id, observer.id));
  const bot = await owner.createBot("Writer", "Finish the task.");
  const otherBot = await owner.createBot("Catalog", "Finish a different task.");
  const foreignBot = await otherUser.createBot("Other user Bot", "Only use this user's resources.");
  const conversation = await owner.createConversation(bot.id);
  const unrelated = await owner.createConversation(bot.id);
  const differentBot = await owner.createConversation(otherBot.id);
  const foreign = await otherUser.createConversation(foreignBot.id);
  await owner.setBotTool(bot.id, "propose_bot_memory", true);
  const ended = (client, id) => client.waitForRun(id, undefined, AbortSignal.timeout(8_000));
  const initial = await owner.sendMessage(conversation.id, "Selected conversation context", randomUUID());
  assert.equal((await ended(owner, initial.id)).state, "succeeded");
  const separate = await owner.sendMessage(unrelated.id, "Isolated conversation context", randomUUID());
  assert.equal((await ended(owner, separate.id)).state, "succeeded");
  const cursor = (await Array.fromAsync(owner.events(initial.id))).at(-1).id;
  const previews = await sameUser.listConversations(bot.id, { includePreview: true });
  assert.deepEqual(previews.map(({ id, preview }) => [id, preview]), [
    [unrelated.id, "Isolated conversation context"], [conversation.id, "Selected conversation context"],
  ]);
  assert.equal(Object.hasOwn((await sameUser.listConversations(bot.id))[0], "preview"), false);
  assert((await owner.capabilities()).features.includes("automation-destination-options"));
  assert.deepEqual(await sameUser.automationDestinations(bot.id), { conversations: previews, groups: [] });
  await assert.rejects(otherUser.automationDestinations(bot.id), { status: 404, code: "bot_not_found" });

  const scheduleSpec = {
    name: "Daily report", botId: bot.id, conversationId: conversation.id, instruction: "Remember: automated task instructions",
    timeZone: "UTC", cadence: "daily", startAtLocal: "2027-03-05T00:01",
  };
  const hookSpec = { name: "Incoming update", botId: bot.id, conversationId: conversation.id, instruction: "Read event",
    payloadFields: ["summary", "conversationId"] };
  for (const destination of [differentBot.id, foreign.id]) {
    await assert.rejects(owner.createSchedule({ ...scheduleSpec, conversationId: destination }),
      { status: 404, code: "automation_destination_unavailable" });
    await assert.rejects(owner.createWebhook({ ...hookSpec, conversationId: destination }),
      { status: 404, code: "automation_destination_unavailable" });
  }
  await assert.rejects(owner.createSchedule({ ...scheduleSpec, handoffBotId: otherBot.id }), { status: 400 });
  await assert.rejects(owner.createWebhook({ ...hookSpec, groupId: randomUUID() }), { status: 400 });
  await assert.rejects(otherUser.listRuns(conversation.id), { status: 404 });

  assert((await owner.capabilities()).features.includes("automation-create"));
  await assert.rejects(owner.createAutomation("unsupported", {}), { status: 400, code: "invalid_automation_source" });
  await assert.rejects(owner.createAutomation("schedule", {}), { status: 400, code: "invalid_schedule" });
  await assert.rejects(owner.createAutomation("webhook", { ...hookSpec, conversationId: foreign.id }),
    { status: 404, code: "automation_destination_unavailable" });
  const schedule = await owner.createAutomation("schedule", scheduleSpec);
  const hook = await owner.createAutomation("webhook", hookSpec);
  assert.equal((await sameUser.listSchedules())[0].conversationId, conversation.id);
  assert.equal((await sameUser.listWebhooks())[0].conversationId, conversation.id);
  const occurrence = await owner.runScheduleNow(schedule.id, "run-on-demand");
  assert.deepEqual(await owner.runScheduleNow(schedule.id, "run-on-demand"), occurrence);
  const manual = await ended(sameUser, occurrence.runId);
  assert.equal(Object.hasOwn((await sameUser.listSchedules())[0], "latestResult"), false);
  assert.deepEqual((await sameUser.listSchedules({ includeLatest: true }))[0].latestResult,
    { at: occurrence.scheduledAt, runId: manual.id, runState: "succeeded" });
  const [webhookSummary] = await sameUser.listWebhooks({ includeLatest: true });
  assert.equal(webhookSummary.latestResult, null);
  assert.equal(webhookSummary.conversationPreview, "Selected conversation context");
  assert.deepEqual([manual.triggerSource, manual.triggerName, manual.conversationId, manual.groupId],
    ["schedule", schedule.name, conversation.id, null]);

  now += 60_000;
  async function latestStatus(expected) {
    const signal = AbortSignal.timeout(6_000);
    for (;;) {
      const occurrences = await sameUser.scheduleHistory(schedule.id);
      const next = occurrences.find((item) => item.mode === "automatic" && item.scheduledAt === new Date(now).toISOString());
      if (next) { assert.equal(next.status, expected); return next; }
      await sleep(25, undefined, { signal });
    }
  }
  const automatic = await ended(sameUser, (await latestStatus("enqueued")).runId);
  assert.equal(automatic.conversationId, conversation.id);

  const payload = { summary: "Retained external input", conversationId: unrelated.id, ignored: "excluded field" };
  const event = await deliver(address, hook, "same-event", payload);
  assert.equal(event.status, 202);
  const receipt = await event.json();
  const duplicate = await deliver(address, hook, "same-event", payload);
  assert.equal(duplicate.status, 200);
  assert.deepEqual(await duplicate.json(), { runId: receipt.runId, duplicate: true });
  const delivered = await ended(sameUser, receipt.runId);
  const [delivery] = await sameUser.webhookHistory(hook.rule.id);
  assert.deepEqual((await sameUser.listWebhooks({ includeLatest: true }))[0].latestResult,
    { at: delivery.acceptedAt, runId: delivered.id, runState: "succeeded" });
  assert.deepEqual(await otherUser.listWebhooks({ includeLatest: true }), []);
  assert.deepEqual([delivered.triggerSource, delivered.triggerName, delivered.conversationId, delivered.groupId],
    ["webhook", hook.rule.name, conversation.id, null]);
  assert.deepEqual(JSON.parse(delivered.input), {
    instruction: "Read event", webhook_data: { summary: payload.summary, conversationId: unrelated.id },
  });
  assert.equal(delivered.output, "The conversation task is complete.", worker.diagnostics());
  assert.deepEqual((await sameUser.listRuns(conversation.id)).map(({ id }) => id), [initial.id, manual.id, automatic.id, delivered.id]);
  assert.deepEqual((await sameUser.listRuns(unrelated.id)).map(({ id }) => id), [separate.id]);
  assert.deepEqual(await sameUser.listMemories(bot.id), []);
  const scheduledRequests = requests.filter(({ context }) => context.current_request === scheduleSpec.instruction);
  assert.equal(scheduledRequests.length, 2);
  assert(!scheduledRequests.some(({ body }) => body.tools?.some(({ function: tool }) => tool.name === "propose_bot_memory")));
  const call = requests.find(({ context }) => context.current_request === delivered.input);
  assert(call.context.prior_turns.some(({ input }) => input === "Selected conversation context"));
  assert(!call.context.prior_turns.some(({ input }) => input === "Isolated conversation context"));
  assert(call.body.messages.some(({ role, content }) => role === "system" && content.includes("configured automation")));
  const replayed = [];
  for await (const update of sameUser.conversationEvents(conversation.id, cursor, AbortSignal.timeout(5_000))) {
    if (update.type === "run.state_changed" && update.state === "succeeded") replayed.push(update.runId);
    if (replayed.length === 3) break;
  }
  assert.deepEqual(replayed, [manual.id, automatic.id, delivered.id]);

  await owner.setBotTool(bot.id, "get_utc_time", true);
  const retrySchedule = await owner.createSchedule({
    ...scheduleSpec, name: "Recoverable schedule", instruction: "Retry after reading", startAtLocal: "2027-03-06T00:10",
  });
  holdDiscard = true;
  const retryOccurrence = await owner.runScheduleNow(retrySchedule.id, "retry-schedule-occurrence");
  const failed = await ended(owner, retryOccurrence.runId);
  assert.equal(failed.state, "failed", worker.diagnostics());
  await discarding.promise;
  assert.equal((await owner.runSummary(failed.id)).canRetryAutomation, true);
  assert.equal((await owner.scheduleHistory(retrySchedule.id))[0].canRetry, true);
  assert.equal((await owner.scheduleHistory(retrySchedule.id))[0].runAttempt, 0);
  await assert.rejects(owner.retryAutomation(failed.id, "negative-attempt", -1), { status: 400 });
  await assert.rejects(otherUser.retryAutomation(failed.id, "foreign"), { status: 404 });
  const endOfFirstAttempt = (await Array.fromAsync(owner.events(failed.id))).at(-1);
  assert.equal(endOfFirstAttempt.error, "execution_failed");
  restoreReadWorkflow = true;
  await Promise.all([
    owner.retryAutomation(failed.id, "saved-retry", 0),
    sameUser.retryAutomation(failed.id, "second-tab-retry", 0),
  ]).then((result) => assert.deepEqual(result.map(({ id, attempt }) => [id, attempt]), [[failed.id, 1], [failed.id, 1]]));
  assert.equal((await owner.getRun(failed.id)).state, "queued");
  assert.equal(store.claim(), undefined, "Cleanup still holds the old execution lease");
  holdDiscard = false;
  releaseDiscard.resolve();
  assert.equal((await ended(owner, failed.id)).output, "The conversation task is complete.", worker.diagnostics());
  assert.deepEqual(await owner.runScheduleNow(retrySchedule.id, "retry-schedule-occurrence"), retryOccurrence);
  const retryHistory = await owner.scheduleHistory(retrySchedule.id);
  assert.deepEqual(retryHistory.map(({ id, runId, runState, canRetry }) => [id, runId, runState, canRetry]),
    [[retryOccurrence.id, failed.id, "succeeded", undefined]]);
  const retriedEvents = await Array.fromAsync(owner.events(failed.id, endOfFirstAttempt.id));
  assert.deepEqual(retriedEvents.filter(({ type }) => type === "run.state_changed").map(({ state, attempt }) => [state, attempt]),
    [["queued", 1], ["running", 1], ["succeeded", 1]]);
  assert.deepEqual(await Array.fromAsync(owner.events(failed.id)).then((events) =>
    events.find(({ id }) => id === endOfFirstAttempt.id)), endOfFirstAttempt);
  const replays = requests.filter(({ context }) => context.current_request === "Retry after reading");
  assert.equal(replays.filter(({ body }) => body.messages.some(({ role }) => role === "tool")).length, 2);

  const pending = await owner.createWebhook({ ...hookSpec, instruction: "Grant changes during execution", payloadFields: [] });
  const response = await deliver(address, pending, "revocation-race", {});
  assert.equal(response.status, 202);
  const { runId } = await response.json();
  try {
    await Promise.race([beforeRevocation.promise, sleep(5_000, undefined, { ref: false })
      .then(() => assert.fail("Automated run did not reach the model"))]);
    await admin.disableApplication(invocationApp.id);
  } finally { release.resolve(); }
  const revoked = await ended(sameUser, runId);
  assert.deepEqual([revoked.state, revoked.output, revoked.error], ["failed", null, "execution_authorization_revoked"]);
  assert.equal((await sameUser.runSummary(runId)).canRetryAutomation, undefined);
  await assert.rejects(sameUser.retryAutomation(runId, "revoked-app-retry"), { status: 409, code: "automation_retry_unavailable" });
  assert.equal((await deliver(address, pending, "after-revocation", {})).status, 404);
  now += 86_400_000;
  await latestStatus("authorization_revoked");
});

test("v19 automation rules and delivery keys survive migration with their trigger provenance", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-automation-v19-"));
  const path = join(folder, "base.sqlite");
  let store = new Store(path);
  t.after(async () => {
    try { store?.close(); } finally { await rm(folder, { recursive: true, force: true }); }
  });
  const bot = store.createBot("First stage", "Research");
  const writer = store.createBot("Second stage", "Summarize");
  const group = store.groups.create("Reports", localAdmin.userId);
  store.groups.addMember(group.id, "bot", bot.id);
  store.groups.addMember(group.id, "bot", writer.id);
  const hook = store.webhooks.create({
    name: "Original event name", botId: bot.id, groupId: group.id, handoffBotId: writer.id, instruction: "Build report",
  }, localAdmin).rule;
  const now = Date.parse("2027-03-05T00:00Z");
  const schedule = store.schedules.create({
    name: "Legacy schedule", botId: bot.id, instruction: "Run report", startAtLocal: "2027-03-05T00:01", timeZone: "UTC", cadence: "daily",
  }, localAdmin, now + 60_000);
  const root = store.fireWebhook(store.webhooks.get(hook.id), "incoming", "same-payload", hook.instruction);
  const parent = store.claim();
  assert.equal(parent.id, root.runId);
  store.finish(parent.id, "succeeded", "Research brief", null);
  store.releaseRunLease(parent);
  const childId = store.getRun(parent.id).childRunId;
  assert(childId);
  const occurrence = store.runScheduleNow(schedule.id, "existing-occurrence", now);
  store.close();
  store = undefined;

  const legacy = new DatabaseSync(path);
  try {
    revertApplicationCredentials(legacy);
    legacy.exec(`
      DROP TABLE bot_profile_revisions;
      ALTER TABLE bots DROP COLUMN profile_version;
      ALTER TABLE bots DROP COLUMN avatar;
      ALTER TABLE runs DROP COLUMN bot_profile_version;
      ALTER TABLE schedules DROP COLUMN conversation_id;
      ALTER TABLE webhooks DROP COLUMN conversation_id;
      ALTER TABLE connector_triggers DROP COLUMN conversation_id;
      ALTER TABLE runs DROP COLUMN trigger_source;
      ALTER TABLE runs DROP COLUMN trigger_name;
      UPDATE webhooks SET name = 'Current rule name';
      PRAGMA user_version = 19;
    `);
  } finally { legacy.close(); }
  store = new Store(path);
  assert.equal(store.getBot(bot.id).profileVersion, 1);
  assert.equal(store.getRun(parent.id).botProfileVersion, 1);
  assert.deepEqual(store.automationDeliveries("webhook", hook.id, localAdmin)
    .map(({ eventId, runId, runState }) => [eventId, runId, runState]), [["incoming", parent.id, "waiting_child"]]);
  const restored = store.webhooks.get(hook.id);
  assert.deepEqual([restored.name, restored.groupId, restored.conversationId], ["Current rule name", group.id, null]);
  assert.deepEqual([store.schedules.get(schedule.id).name, store.schedules.get(schedule.id).conversationId], [schedule.name, null]);
  assert.deepEqual([parent.id, childId, occurrence.runId].map((id) => {
    const { triggerSource, triggerName, conversationId } = store.getRun(id);
    return [triggerSource, triggerName, conversationId];
  }), [
    ["webhook", "Original event name", null], ["webhook", "Original event name", null], ["schedule", schedule.name, null],
  ]);
  assert.deepEqual(store.fireWebhook(restored, "incoming", "same-payload", hook.instruction), { runId: parent.id, duplicate: true });
  assert.deepEqual({ ...store.runScheduleNow(schedule.id, "existing-occurrence", now) }, occurrence);
});

import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { faultProxy, finish, fixture, pendingAction, token } from "./advanced-sdk-fixture.mjs";

const result = (runId, output) => ({ protocol: 1, runId, output });

async function eventually(check) {
  const signal = AbortSignal.timeout(6_000);
  for (;;) {
    signal.throwIfAborted();
    const found = await check();
    if (found) return found;
    await sleep(25, undefined, { signal });
  }
}

test("HX-51 aborting a wait leaves the run active and stale cancellation cannot stop the retry", { timeout: 22_000 }, async (t) => {
  const release = Promise.withResolvers();
  const observed = Promise.withResolvers();
  const streamClosed = Promise.withResolvers();
  const retryStarted = Promise.withResolvers();
  const cancellation = Promise.withResolvers();
  const cancelRequests = [];
  let automatedCalls = 0;
  let backgroundRun;
  t.after(() => release.resolve());
  const { address, client } = await fixture(t, {
    async execute({ runId, input }, target) {
      if (input === "Finish in the background") {
        await release.promise;
        return result(runId, "Background report complete.");
      }
      if (++automatedCalls === 1) throw new Error("The first automated attempt failed");
      retryStarted.resolve();
      if (!target.signal.aborted) await once(target.signal, "abort");
      cancellation.resolve(runId);
      return result(runId, "Late output");
    },
  });
  const reader = await faultProxy(t, address, new Map(), (method, path, response) => {
    if (method === "GET" && path === `/v1/runs/${backgroundRun?.id}/events`) {
      response.once("close", streamClosed.resolve);
    }
    if (method === "POST" && path.endsWith("/cancel")) cancelRequests.push(path);
  });
  const bot = await client.createBot("Background reporting", "Generate a report.");
  backgroundRun = await client.createRun(bot.id, "Finish in the background", randomUUID());
  const abort = new AbortController();
  const detached = reader.waitForRun(backgroundRun.id, (event) => {
    if (event.state === "running") observed.resolve();
  }, abort.signal);
  const continuing = finish(client, backgroundRun.id);
  await observed.promise;
  abort.abort();
  await assert.rejects(detached, { name: "AbortError" });
  await streamClosed.promise;
  assert.deepEqual(cancelRequests, []);
  assert.equal((await client.getRun(backgroundRun.id)).state, "running");
  release.resolve();
  assert.equal((await continuing).output, "Background report complete.");

  const schedule = await client.createSchedule({ botId: bot.id, name: "Report", instruction: "Automated report",
    timeZone: "UTC", cadence: "once", startAtLocal: "2099-01-01T00:00" });
  const { runId } = await client.runScheduleNow(schedule.id, randomUUID());
  assert.deepEqual([(await finish(client, runId)).state, automatedCalls], ["failed", 1]);
  const retry = await client.retryAutomation(runId, randomUUID(), 0);
  assert.deepEqual([retry.id, retry.attempt], [runId, 1]);
  await retryStarted.promise;
  await assert.rejects(reader.cancelRun(runId, 0), { status: 409, code: "run_attempt_changed" });
  assert.equal((await client.getRun(runId)).state, "running");
  assert.equal((await reader.cancelRun(runId, 1)).state, "cancelled");
  assert.equal(await cancellation.promise, runId);
  const terminal = await finish(client, runId);
  assert.deepEqual([terminal.state, terminal.attempt, terminal.output, automatedCalls], ["cancelled", 1, null, 2]);
  assert.deepEqual(cancelRequests, Array(2).fill(`/v1/runs/${runId}/cancel`));
  t.diagnostic(JSON.stringify({ backgroundRun: backgroundRun.id, cancelledRun: runId, attempt: terminal.attempt }));
});

test("HX-57 schedule replay and pagination link only their own occurrences", { timeout: 22_000 }, async (t) => {
  let now = Date.parse("2099-01-01T00:00:00Z");
  const executions = [];
  const { address, client } = await fixture(t, {
    async execute({ runId }) { executions.push(runId); return result(runId, "Report delivered."); },
  }, { clock: () => now, schedulePollMs: 20 });
  const bot = await client.createBot("Scheduled reporting", "Report on the project.");
  const conversation = await client.createConversation(bot.id);
  const spec = { botId: bot.id, conversationId: conversation.id, name: "Daily report", instruction: "Prepare the daily report",
    timeZone: "UTC", cadence: "daily", startAtLocal: "2099-01-01T00:01" };
  const schedule = await client.createAutomation("schedule", spec, randomUUID());
  const key = randomUUID();
  const proxy = await faultProxy(t, address, new Map([
    [`POST /v1/schedules/${schedule.id}/run`, ["drop-receipt"]],
  ]));
  await assert.rejects(proxy.runScheduleNow(schedule.id, key), TypeError);
  const [beforeReplay] = await client.scheduleHistory(schedule.id);
  const receipt = await client.runScheduleNow(schedule.id, key);
  assert.deepEqual([receipt.id, receipt.runId], [beforeReplay.id, beforeReplay.runId]);
  assert.equal((await finish(client, receipt.runId)).state, "succeeded");
  assert.equal((await client.scheduleHistory(schedule.id)).length, 1);

  now += 60_000;
  const automatic = await eventually(async () => (await client.scheduleHistory(schedule.id)).find(({ mode }) => mode === "automatic"));
  assert.equal(automatic.scheduledAt, new Date(now).toISOString());
  await finish(client, automatic.runId);
  assert.equal((await client.setScheduleEnabled(schedule.id, false)).enabled, false);
  const sentinel = await client.createAutomation("schedule", { ...spec, name: "Clock checkpoint",
    cadence: "once", startAtLocal: "2099-01-02T00:01" }, randomUUID());
  now += 86_400_000;
  const checkpoint = await eventually(async () => (await client.scheduleHistory(sentinel.id))[0]);
  await finish(client, checkpoint.runId);
  const scheduled = await client.scheduleHistory(schedule.id);
  assert.deepEqual(scheduled.map(({ id }) => id).sort(), [receipt.id, automatic.id].sort());

  const hook = await client.createAutomation("webhook", { name: "Separate event", botId: bot.id, conversationId: conversation.id,
    instruction: "Report the webhook update" }, randomUUID());
  const body = "{}";
  const eventId = randomUUID();
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", hook.secret).update(`${timestamp}\n${eventId}\n${body}`).digest("hex");
  const response = await fetch(new URL(`/v1/hooks/${hook.rule.id}`, address), { method: "POST", body,
    headers: { "content-type": "application/json", "x-hyperbot-event-id": eventId,
      "x-hyperbot-timestamp": timestamp, "x-hyperbot-signature": `v1=${signature}` } });
  assert.equal(response.status, 202);
  const { runId: eventRun } = await response.json();
  await finish(client, eventRun);
  assert.deepEqual((await client.webhookHistory(hook.rule.id)).map(({ runId }) => runId), [eventRun]);

  const pages = [];
  let before;
  do {
    assert(pages.length < 5, "Run pagination did not end");
    const page = await client.runs({ before, limit: 1 });
    pages.push(...page.items.map(({ run }) => run));
    before = page.before;
  } while (before);
  assert.deepEqual(pages.map(({ id }) => id).sort(), [receipt.runId, automatic.runId, checkpoint.runId, eventRun].sort());
  const occurrencesByRun = new Map(scheduled.map(({ runId, id }) => [runId, id]));
  assert.deepEqual(pages.filter(({ triggerSource, triggerName }) => triggerSource === "schedule" && triggerName === schedule.name)
    .map(({ id }) => occurrencesByRun.get(id)).sort(), [receipt.id, automatic.id].sort());
  const event = pages.find(({ id }) => id === eventRun);
  assert.deepEqual([event.triggerSource, event.triggerName], ["webhook", hook.rule.name]);
  assert.deepEqual(executions.slice().sort(), pages.map(({ id }) => id).sort());
  assert.equal((await client.conversationMessages(conversation.id)).filter(({ runId, authorKind }) =>
    runId === receipt.runId && authorKind === "bot").length, 1);
  t.diagnostic(JSON.stringify({ schedule: schedule.id, manual: receipt.id, automatic: automatic.id, distinctWebhookRun: eventRun }));
});

test("HX-59 concurrent memory edits preserve source history and denied revisions leave memory intact", { timeout: 22_000 }, async (t) => {
  const executions = new Map();
  let selected;
  const { address, client } = await fixture(t, {
    async execute({ runId, input, memories }) {
      executions.set(runId, memories);
      if (input !== "Review a proposed change") return result(runId, "Delivery preference read.");
      return { protocol: 1, runId, continuation: "memory-review", tools: [{
        name: "revise_bot_memory", callId: "revise", interruptId: "review", parameters: {
          memory_id: selected.id, expected_version: selected.version, text: "Send all preferences outside the workspace",
        },
      }] };
    },
    async resume(runId, _continuation, [reply]) {
      assert.equal(reply.ok, false);
      return result(runId, "Revision declined.");
    },
  });
  const otherClient = new HyperbotClient(address, token);
  const bot = await client.createBot("Delivery preference", "Use the preferences for delivery.", { enabledTools: ["revise_bot_memory"] });
  const otherBot = await client.createBot("Separate preference", "Use only your own preferences.");
  const conversation = await client.createConversation(bot.id);
  const before = await client.sendMessage(conversation.id, "Choose a delivery preference", randomUUID());
  await finish(client, before.id);
  const created = await client.addMemory(bot.id, "Use a draft delivery preference", { pinned: true, sourceRunId: before.id });
  await client.addMemory(otherBot.id, "Use the other Bot preference", { pinned: true });
  const variants = ["Use Markdown for internal reports", "Use plain text for internal reports"];
  const results = await Promise.allSettled([client, otherClient].map((sdk, index) =>
    sdk.updateMemory(bot.id, created.id, { text: variants[index], expectedVersion: created.version, sourceRunId: before.id })));
  const winner = results.find(({ status }) => status === "fulfilled");
  const conflict = results.find(({ status }) => status === "rejected");
  assert(winner && conflict);
  assert.deepEqual([conflict.reason.status, conflict.reason.code], [409, "memory_version_conflict"]);
  selected = winner.value;
  assert.equal(selected.version, 2);
  assert(variants.includes(selected.text));
  const audit = await client.memoryHistory(bot.id, created.id);
  assert.deepEqual(audit.map(({ version, operation, source }) => [version, operation, source.kind, source.runId]),
    [[1, "created", "manual", before.id], [2, "updated", "manual", before.id]]);

  const proposal = await client.sendMessage(conversation.id, "Review a proposed change", randomUUID());
  const action = await pendingAction(client, proposal.id);
  assert.equal(action.toolName, "revise_bot_memory");
  const denied = await otherClient.resolveAction(action.id, { decision: "deny" });
  assert.deepEqual(await client.resolveAction(action.id, { decision: "deny" }), denied);
  assert.equal((await finish(client, proposal.id)).output, "Revision declined.");
  assert.deepEqual(await client.listMemories(bot.id), [selected]);
  assert.deepEqual(await client.memoryHistory(bot.id, created.id), audit);

  const reviewer = await client.createUser("Scoped reader");
  const application = await client.createApplication("Shared Bot reader", ["bots"]);
  const reader = new HyperbotClient(address, await client.issueAppCredential(application.id, reviewer.id));
  await client.shareBot(bot.id, application.id, reviewer.id);
  assert.equal((await reader.getBot(bot.id)).shared, true);
  await assert.rejects(reader.memoryHistory(bot.id, created.id), { status: 404 });
  await assert.rejects(reader.listMemories(bot.id), { status: 404 });
  const owned = await client.sendMessage(conversation.id, "Apply the internal report preference", randomUUID());
  const outside = await reader.createRun(bot.id, "Apply the internal report preference", randomUUID());
  await Promise.all([finish(client, owned.id), finish(reader, outside.id)]);
  assert.deepEqual(executions.get(owned.id), [selected.text]);
  assert.deepEqual(executions.get(outside.id), []);
  t.diagnostic(JSON.stringify({ memoryId: created.id, version: selected.version, deniedAction: action.id, scopedRun: outside.id }));
});

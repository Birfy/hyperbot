import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Store } from "../packages/persistence/dist/store.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { conversationScheduleProfile, waitForScheduleApproval } from "./support/conversation-schedule.mjs";
import { modelReply } from "./support/openai.mjs";
import { start, stop } from "./support/process.mjs";

test("approved follow-ups create one schedule in the originating conversation across restarts", { timeout: 40_000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-schedule-chat-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const database = join(folder, "schedule.sqlite");
  const store = new Store(database);
  const bot = store.createBot("Planner", "Help the user plan follow-ups.");
  const otherBot = store.createBot("Reader", "Reply briefly.");
  store.close();
  const profile = await conversationScheduleProfile(folder, [bot.id]);
  const future = new Date(Date.now() + 3_600_000).toISOString().slice(0, 16);
  const spec = { name: "Review", instruction: "Reply with FOLLOW-UP-RESULT.", startAtLocal: future, timeZone: "UTC", cadence: "once" };
  const requests = [];
  const upstream = createServer(async (req, res) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    const input = body.messages.findLast(({ role }) => role === "user")?.content ?? "";
    const hasSchedule = !!body.tools?.some(({ function: fn }) => fn.name === "schedule_follow_up");
    const tool = body.messages.findLast(({ role }) => role === "tool");
    const options = { model: "scheduler-fixture", id: randomUUID() };
    requests.push({ input, hasSchedule, tool });
    if (body.messages.some(({ content }) => typeof content === "string" && content.includes('"decision":"ignore|respond|intervene"'))) {
      return modelReply(res, body, { role: "assistant", content: JSON.stringify({ decision: "respond", effort: "quick", reason: "fixture" }) }, options);
    }
    if (!tool && hasSchedule && input.includes("Propose a follow-up")) {
      return modelReply(res, body, { role: "assistant", content: null, tool_calls: [{ id: randomUUID(), type: "function",
        function: { name: "schedule_follow_up", arguments: JSON.stringify(spec) } }] }, options);
    }
    const content = input.includes("FOLLOW-UP-RESULT") && !tool ? "FOLLOW-UP-RESULT" : tool?.content ?? "No scheduled work.";
    modelReply(res, body, { role: "assistant", content }, options);
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const token = "hyperbot-schedule-conversation-owner";
  const workerToken = "hyperbot-schedule-conversation-worker";
  async function launch() {
    const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
      HYPERBOT_MODEL: "scheduler-fixture", HYPERBOT_MODEL_KEY: "fixture", HYPERBOT_MODEL_URL: `http://127.0.0.1:${upstream.address().port}/v1`,
      HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0",
    }, "Hyperbot worker listening at ");
    const server = await start(t, process.execPath, "apps/server/dist/main.js", {
      HYPERBOT_API_TOKEN: token, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: worker.address, HYPERBOT_PORT: "0",
      HYPERBOT_DB: database, HYPERBOT_PROFILE: profile,
    }, "Hyperbot API listening at ");
    return { worker, server, client: new HyperbotClient(server.address, token) };
  }
  let { worker, server, client } = await launch();
  const done = (runId) => client.waitForRun(runId, undefined, AbortSignal.timeout(8_000));
  const chat = await client.createConversation(bot.id);
  const deniedChat = await client.createConversation(bot.id);
  const excludedChat = await client.createConversation(otherBot.id);
  const excluded = await client.sendMessage(excludedChat.id, "Propose a follow-up for an ungranted Bot", randomUUID());
  assert.equal((await done(excluded.id)).state, "succeeded");
  assert(!requests.at(-1).hasSchedule);

  const refused = await client.sendMessage(deniedChat.id, "Propose a follow-up to decline", randomUUID());
  const refusal = await waitForScheduleApproval(client, refused.id);
  await client.resolveAction(refusal.id, { decision: "deny" });
  assert.equal((await done(refused.id)).state, "succeeded");
  assert.deepEqual(await client.listSchedules(), []);

  const accepted = await client.sendMessage(chat.id, "Propose a follow-up to approve", randomUUID());
  const approval = await waitForScheduleApproval(client, accepted.id);
  assert.equal(approval.kind, "approval");
  assert.equal(approval.toolName, "schedule_follow_up");
  assert.deepEqual(approval.parameters, spec);
  assert.deepEqual(await client.listSchedules(), []);
  await stop(server.child);
  await stop(worker.child);
  ({ worker, server, client } = await launch());
  await client.resolveAction(approval.id, { decision: "approve" });
  const completed = await done(accepted.id);
  assert.equal(completed.state, "succeeded", `${server.diagnostics()}\n${worker.diagnostics()}`);
  const [schedule] = await client.listSchedules();
  assert.deepEqual([schedule.botId, schedule.conversationId, schedule.groupId, schedule.cadence], [bot.id, chat.id, null, "once"]);
  assert.match(completed.output, new RegExp(schedule.id));
  await client.resolveAction(approval.id, { decision: "approve" });
  assert.equal((await client.listSchedules()).length, 1);

  const occurrence = await client.runScheduleNow(schedule.id, randomUUID());
  assert.equal((await done(occurrence.runId)).output, "FOLLOW-UP-RESULT");
  assert(!requests.at(-1).hasSchedule, "a follow-up run must not schedule another one");
  assert((await client.conversationChat(chat.id)).messages.some(({ runId, text }) => runId === occurrence.runId && text === "FOLLOW-UP-RESULT"));
  assert(!(await client.conversationChat(deniedChat.id)).messages.some(({ runId }) => runId === occurrence.runId));

  const room = await client.createGroup("Planning");
  await client.addGroupMember(room.id, "bot", bot.id);
  const { runs: [groupRequest] } = await client.postMessage(room.id,
    { input: "Propose a follow-up for this group", mentionedBotIds: [bot.id] }, randomUUID());
  const groupApproval = await waitForScheduleApproval(client, groupRequest.id);
  await client.resolveAction(groupApproval.id, { decision: "approve" });
  assert.equal((await done(groupRequest.id)).state, "succeeded");
  const groupSchedule = (await client.listSchedules()).find(({ groupId }) => groupId === room.id);
  assert.deepEqual([groupSchedule.botId, groupSchedule.conversationId, groupSchedule.handoffBotId], [bot.id, null, null]);
  const groupOccurrence = await client.runScheduleNow(groupSchedule.id, randomUUID());
  assert.equal((await done(groupOccurrence.runId)).output, "FOLLOW-UP-RESULT");
  assert((await client.conversationChat(room.id)).messages.some(({ runId }) => runId === groupOccurrence.runId));
  assert(!requests.at(-1).hasSchedule);

  const normal = await client.createSchedule({ ...spec, botId: bot.id, conversationId: chat.id }, randomUUID());
  await stop(server.child);
  await stop(worker.child);
  const restored = new Store(database);
  const resumedAt = Date.parse(schedule.nextRunAt) + 120_000;
  let catchUp;
  try {
    catchUp = restored.processScheduledRun(schedule.id, resumedAt, resumedAt);
    assert.equal(catchUp.mode, "automatic");
    assert.equal(catchUp.scheduledAt, schedule.nextRunAt);
    assert.equal(restored.processScheduledRun(schedule.id, resumedAt, resumedAt), undefined);
    assert.equal(restored.processScheduledRun(normal.id, resumedAt, resumedAt).status, "missed");
  } finally { restored.close(); }
  ({ worker, server, client } = await launch());
  assert.equal((await done(catchUp.runId)).output, "FOLLOW-UP-RESULT");
  assert((await client.conversationChat(chat.id)).messages.some(({ runId }) => runId === catchUp.runId));
});

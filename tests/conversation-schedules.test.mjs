import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { Store } from "../packages/persistence/dist/store.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { conversationScheduleProfile, waitForScheduleApproval } from "./support/conversation-schedule.mjs";
import { modelReply } from "./support/openai.mjs";
import { start, stop } from "./support/process.mjs";

test("approved private and recurring group follow-ups deliver in the originating conversation across restarts", { timeout: 55_000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-schedule-chat-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const database = join(folder, "schedule.sqlite");
  const store = new Store(database);
  const bot = store.createBot("Planner", "Help the user plan follow-ups.");
  const otherBot = store.createBot("Reader", "Reply briefly.");
  store.close();
  const clockFile = join(folder, "clock");
  const setTime = async (timestamp) => {
    await writeFile(`${clockFile}.next`, String(timestamp));
    await rename(`${clockFile}.next`, clockFile);
  };
  await setTime(Date.now());
  const profile = await conversationScheduleProfile(folder, [bot.id], { clockFile });
  const future = new Date(Date.now() + 3_600_000).toISOString().slice(0, 16);
  const spec = { name: "Review", instruction: "Reply with FOLLOW-UP-RESULT.", startAtLocal: future, timeZone: "UTC", cadence: "once" };
  const year = new Date().getUTCFullYear() + 1;
  const weekly = { ...spec, name: "Weekly group review", startAtLocal: `${year}-01-15T09:00`, timeZone: "Asia/Shanghai", cadence: "weekly" };
  const weeklyInstants = [`${year}-01-15T01:00:00.000Z`, `${year}-01-22T01:00:00.000Z`];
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
      const proposal = input.includes("for this group") ? weekly : spec;
      return modelReply(res, body, { role: "assistant", content: null, tool_calls: [{ id: randomUUID(), type: "function",
        function: { name: "schedule_follow_up", arguments: JSON.stringify(proposal) } }] }, options);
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
  const unrelatedRoom = await client.createGroup("Other planning group");
  await client.addGroupMember(room.id, "bot", bot.id);
  await client.addGroupMember(unrelatedRoom.id, "bot", bot.id);
  const { runs: [groupRequest] } = await client.postMessage(room.id,
    { input: "Propose a follow-up for this group", mentionedBotIds: [bot.id] }, randomUUID());
  const groupApproval = await waitForScheduleApproval(client, groupRequest.id);
  assert.deepEqual(groupApproval.parameters, weekly);
  assert.deepEqual((await client.listSchedules()).filter(({ groupId }) => groupId === room.id), []);
  const groupResolution = await client.resolveAction(groupApproval.id, { decision: "approve" });
  assert.equal((await done(groupRequest.id)).state, "succeeded");
  const [groupSchedule] = (await client.listSchedules()).filter(({ groupId }) => groupId === room.id);
  assert.deepEqual([groupSchedule.botId, groupSchedule.conversationId, groupSchedule.handoffBotId, groupSchedule.timeZone, groupSchedule.cadence],
    [bot.id, null, null, weekly.timeZone, weekly.cadence]);
  assert.equal(groupSchedule.nextRunAt, weeklyInstants[0]);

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

  assert.deepEqual(await client.resolveAction(groupApproval.id, { decision: "approve" }), groupResolution);
  const weeklyRuns = [];
  for (const scheduledAt of weeklyInstants) {
    await setTime(Date.parse(scheduledAt));
    const deadline = AbortSignal.timeout(8_000);
    let occurrence;
    while (!(occurrence = (await client.scheduleHistory(groupSchedule.id)).find((item) => item.scheduledAt === scheduledAt))) {
      await sleep(30, undefined, { signal: deadline });
    }
    assert.equal(occurrence.mode, "automatic");
    const result = await done(occurrence.runId);
    assert.deepEqual([result.state, result.botId, result.groupId, result.triggerSource, result.output],
      ["succeeded", bot.id, room.id, "schedule", "FOLLOW-UP-RESULT"]);
    assert(!requests.at(-1).hasSchedule);
    weeklyRuns.push(result.id);
  }
  assert.equal(new Set(weeklyRuns).size, 2);
  assert.deepEqual((await client.scheduleHistory(groupSchedule.id)).map(({ runId }) => runId).sort(), [...weeklyRuns].sort());
  assert.equal((await client.listSchedules()).find(({ id }) => id === groupSchedule.id).nextRunAt, `${year}-01-29T01:00:00.000Z`);
  const groupResults = (await client.conversationChat(room.id)).messages.filter(({ runId }) => weeklyRuns.includes(runId));
  assert.deepEqual(groupResults.map(({ authorId, runId, text }) => [authorId, runId, text]),
    weeklyRuns.map((id) => [bot.id, id, "FOLLOW-UP-RESULT"]));
  assert(!(await client.conversationChat(unrelatedRoom.id)).messages.some(({ runId }) => weeklyRuns.includes(runId)));

  const { runs: [revoked] } = await client.postMessage(room.id,
    { input: "Propose a follow-up before membership changes", mentionedBotIds: [bot.id] }, randomUUID());
  const staleApproval = await waitForScheduleApproval(client, revoked.id);
  await client.removeGroupMember(room.id, "bot", bot.id);
  await client.addGroupMember(room.id, "bot", bot.id);
  assert.equal((await done(revoked.id)).error, "execution_authorization_revoked");
  await assert.rejects(client.resolveAction(staleApproval.id, { decision: "approve" }), { status: 409 });
  assert.deepEqual(await client.listActions(revoked.id), []);
  assert.deepEqual((await client.listSchedules()).filter(({ groupId }) => groupId === room.id).map(({ id }) => id), [groupSchedule.id]);
});

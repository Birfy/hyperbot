import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { localAdmin } from "../packages/persistence/dist/access.js";
import { createApi } from "../packages/http/dist/api.js";
import { WorkerRuntime } from "../packages/agent-core/dist/index.js";
import { Store } from "../packages/persistence/dist/store.js";
import { KeywordMemories, RecentTurns, RollingSummary, estimateContextTokens } from "../packages/core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { modelReply } from "./support/openai.mjs";
import { start } from "./support/process.mjs";

test("context strategies enforce the history budget, persist provenance, and protect the current input", { timeout: 45_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-context-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = [];
  const model = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const raw = body.messages.findLast(({ role }) => role === "user")?.content;
    const context = raw.startsWith("{") ? JSON.parse(raw) : { current_request: raw };
    calls.push({ body, context });
    const answer = { role: "assistant", content: "Received." };
    if (context.current_request === "Ask me for the deliverable format first" && !body.messages.some(({ role }) => role === "tool")) {
      answer.content = null;
      answer.tool_calls = [{ id: "format", type: "function", function: { name: "ask_user",
        arguments: JSON.stringify({ question: "Which format should I use?", options: ["Markdown", "Text"] }) } }];
    }
    modelReply(response, body, answer, { id: `context-${calls.length}`, model: "context-fixture" });
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => model.close(resolve)));
  const token = "context-test-owner-token-local";
  const workerToken = "context-test-worker-token-local";
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: "context-fixture",
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, HYPERBOT_MODEL_KEY: "loopback-fixture",
  }, "Hyperbot worker listening at ");

  let app;
  async function open(compressor) {
    const store = new Store(join(directory, "context.sqlite"));
    app = createApi({ store, token, compressor, memories: store, retriever: new KeywordMemories(),
      runtime: new WorkerRuntime(new URL(worker.address), workerToken) });
    const base = await app.listen({ host: "127.0.0.1", port: 0 });
    return { base, client: new HyperbotClient(base, token) };
  }
  t.after(async () => { await app?.close(); });
  const recentTurns = new RecentTurns(220);
  let { base, client } = await open(recentTurns);
  const bot = await client.createBot("Guide", "Always use the current instruction with the Bot's charter.");
  const conversation = await client.createConversation(bot.id);
  const send = (input) => client.sendMessage(conversation.id, input, randomUUID());
  async function finish(id) {
    const result = await client.waitForRun(id, undefined, AbortSignal.timeout(8_000));
    assert.equal(result.state, "succeeded", worker.diagnostics());
    return result;
  }

  const older = await send(`Original first turn${"Old".repeat(110)}`);
  await finish(older.id);
  const newest = await send("Most recent turn");
  await finish(newest.id);
  const protectedRequest = `Current instruction:${"key".repeat(80)}🌱`;
  const first = await send(protectedRequest);
  await finish(first.id);
  const saved = await client.runContext(first.id, 0);
  assert.deepEqual(saved.strategy, { id: "recent-turns", version: "1" });
  assert.deepEqual(saved.fragments, [{ kind: "source", sourceId: newest.id }]);
  assert.equal(saved.estimatedTokens, estimateContextTokens(saved.modelHistory));
  assert(saved.estimatedTokens < 220);
  assert.deepEqual(calls.at(-1).context, { current_request: protectedRequest,
    prior_turns: [{ input: newest.input, output: "Received." }], bot_notes: [] });
  assert.match(calls.at(-1).body.messages[0].content, /Bot's charter/);
  await assert.rejects(client.runContext(first.id, -1), { status: 400 });
  await assert.rejects(client.runContext(first.id, 1), { status: 404 });

  const groupGate = Promise.withResolvers();
  const groupArrived = Promise.withResolvers();
  let groupMode = "gate";
  t.after(() => groupGate.resolve());
  const summary = "We discussed the format and current task earlier.";
  const summaryCompressor = { id: "summary-plus-recent", version: "2", tokenBudget: 900,
    async compact(history, budget) {
      if (history[0].kind === "group_message") {
        if (groupMode === "reject") return [{ kind: "source", sourceId: older.id }];
        if (groupMode === "over-budget") return [{ kind: "summary", sourceIds: [history[0].id], text: "long".repeat(400) }];
        groupArrived.resolve();
        await groupGate.promise;
        return recentTurns.compact(history, budget);
      }
      const raw = history.at(-1);
      raw.value.input = "Plugin override attempt";
      return [{ kind: "summary", sourceIds: history.slice(0, -1).map(({ id }) => id), text: summary },
        { kind: "source", sourceId: raw.id }];
    } };
  await app.close();
  ({ base, client } = await open(summaryCompressor));
  const second = await send(protectedRequest);
  await finish(second.id);
  const changed = await client.runContext(second.id);
  assert.deepEqual(changed.strategy, { id: "summary-plus-recent", version: "2" });
  assert.equal(changed.tokenBudget, 900);
  assert.deepEqual(changed.fragments, [{ kind: "summary", sourceIds: [older.id, newest.id], text: summary },
    { kind: "source", sourceId: first.id }]);
  assert.equal(changed.estimatedTokens, estimateContextTokens(changed.modelHistory));
  assert(changed.estimatedTokens <= 900);
  assert.deepEqual(calls.at(-1).context.history_summaries, [summary]);
  assert.deepEqual(calls.at(-1).context.prior_turns, [{ input: protectedRequest, output: "Received." }]);
  assert.equal(calls.at(-1).context.current_request, protectedRequest);
  assert.deepEqual(await client.runContext(first.id), saved);
  assert.equal((await client.listRuns(conversation.id))[0].input, older.input);

  const user = await client.createUser("Peer");
  const peerApp = await client.createApplication("Group", ["groups"]);
  const peer = new HyperbotClient(base, await client.issueAppCredential(peerApp.id, user.id));
  const group = await client.createGroup("Discussion");
  const another = await client.createGroup("Separate");
  await client.addGroupMember(group.id, "bot", bot.id);
  await client.addGroupMember(group.id, "user", user.id);
  const before = await client.postGroupMessage(group.id, { input: "Earlier group message" }, randomUUID());
  await client.postGroupMessage(another.id, { input: "Message from another group" }, randomUUID());
  const meeting = (await client.postGroupMessage(group.id, { input: "Summarize the discussion", mentionedBotIds: [bot.id] }, randomUUID())).runs[0];
  try {
    await Promise.race([groupArrived.promise, sleep(5_000, undefined, { ref: false })
      .then(() => assert.fail("Group compressor was not reached"))]);
    await peer.postGroupMessage(group.id, { input: "Message after the task" }, randomUUID());
  } finally { groupGate.resolve(); }
  await finish(meeting.id);
  assert.deepEqual((await client.runContext(meeting.id)).fragments, [{ kind: "source", sourceId: before.message.id }]);
  const meetingMessages = calls.at(-1).body.messages.map(({ content }) => content).join("\n");
  assert(meetingMessages.includes(before.message.text));
  assert(!meetingMessages.includes("Message from another group"));
  assert(!meetingMessages.includes("Message after the task"));
  await assert.rejects(peer.runContext(meeting.id), { status: 404 });

  groupMode = "reject";
  const protectedRun = (await client.postGroupMessage(group.id, { input: "Continue the summary", mentionedBotIds: [bot.id] }, randomUUID())).runs[0];
  await finish(protectedRun.id);
  const recovered = await client.runContext(protectedRun.id);
  assert.deepEqual(recovered.strategy, { id: "recent-turns", version: "1" });
  assert.deepEqual(recovered.fallbackFrom, changed.strategy);
  assert(!recovered.fragments.some(({ sourceId }) => sourceId === older.id));
  assert.equal(calls.at(-1).context.current_request, "Continue the summary");

  groupMode = "over-budget";
  const fallbackRun = (await client.postGroupMessage(group.id, { input: "Finalize the document", mentionedBotIds: [bot.id] }, randomUUID())).runs[0];
  await finish(fallbackRun.id);
  const budgetRecovered = await client.runContext(fallbackRun.id);
  assert.deepEqual(budgetRecovered.fallbackFrom, changed.strategy);
  assert(budgetRecovered.estimatedTokens <= 900);
  assert.equal(calls.at(-1).context.history_summaries, undefined);

  await app.close();
  ({ client } = await open({ id: "off-test", version: "1", tokenBudget: 0,
    compact() { throw new Error("Must not run when budget is zero"); },
  }));
  await client.setBotTool(bot.id, "ask_user", true);
  const approvalRun = await send("Ask me for the deliverable format first");
  let action;
  const deadline = AbortSignal.timeout(8_000);
  while (!action) {
    [action] = await client.listActions(approvalRun.id);
    if (!action) await sleep(35, undefined, { signal: deadline });
  }
  await client.resolveAction(action.id, { decision: "answer", text: "Markdown" });
  await finish(approvalRun.id);
  assert.deepEqual((await client.runContext(approvalRun.id)).modelHistory, { history: [] });
  assert.equal(calls.at(-1).context.current_request, "Ask me for the deliverable format first");
  assert.equal(calls.at(-1).body.messages.find(({ role }) => role === "tool").tool_call_id, "format");
});

test("a saved context keeps its original sources when an earlier automation succeeds on retry", async (t) => {
  const store = new Store(":memory:");
  const bot = store.createBot("History", "Use the requested context.");
  const chat = store.createConversation(bot.id, localAdmin.userId);
  function settle(run, state, output, error = null) {
    const lease = store.claim();
    assert.equal(lease.id, run.id);
    store.finish(run.id, state, output, error);
    store.releaseRunLease(lease);
  }
  function completed(input) {
    const { run } = store.enqueue(bot.id, chat.id, input, randomUUID(), localAdmin);
    settle(run, "succeeded", "Original reply");
    return run;
  }
  const first = completed("The oldest completed turn");
  const schedule = store.schedules.create({
    botId: bot.id, conversationId: chat.id, name: "Earlier automation", instruction: "Earlier scheduled turn",
    cadence: "once", timeZone: "UTC", startAtLocal: "2099-01-01T00:00",
  }, localAdmin, Date.parse("2099-01-01T00:00Z"));
  const { runId: priorId } = store.runScheduleNow(schedule.id, "initial", Date.now());
  settle(store.getRun(priorId), "failed", null, "execution_failed");
  for (let index = 0; index < 31; index++) completed(`Completed turn ${index + 1}`);

  const requests = [];
  const token = "saved-context-retry-owner-token";
  const api = createApi({ store, token, memories: store, retriever: new KeywordMemories(), logger: false,
    compressor: { id: "first-plus-recent", version: "1", compact(history) {
      if (history.length < 2) return history.map(({ id }) => ({ kind: "source", sourceId: id }));
      return [
        { kind: "summary", sourceIds: [history[0].id], text: "Summary of the oldest completed turn." },
        { kind: "source", sourceId: history[1].id },
      ];
    } },
    runtime: { async execute(request) {
      requests.push(request);
      return { protocol: 1, runId: request.runId, output: "Delivered" };
    } },
  });
  t.after(() => api.close());
  const client = new HyperbotClient(await api.listen({ port: 0, host: "127.0.0.1" }), token);
  const finish = (id) => client.waitForRun(id, undefined, AbortSignal.timeout(5_000));
  const current = await client.sendMessage(chat.id, "Check the original history", "current");
  assert.equal((await finish(current.id)).state, "succeeded");
  const saved = await client.runContext(current.id);
  assert.deepEqual(saved.fragments[0].sourceIds, [first.id]);
  assert.deepEqual(saved.modelHistory.history, [{ input: "Completed turn 1", output: "Original reply" }]);
  assert.deepEqual(saved.modelHistory.historySummaries, requests[0].historySummaries);

  await client.retryAutomation(priorId, "retry");
  assert.equal((await finish(priorId)).state, "succeeded");
  const recent = store.historyBefore(current);
  assert.equal(recent.length, 32);
  assert.equal(recent[0].id, priorId);
  assert(!recent.some(({ id }) => id === first.id));
  assert.deepEqual(await client.runContext(current.id, 0), saved);
});

test("rolling summaries carry validated private sources beyond the raw window and across restarts", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-rolling-context-"));
  const database = join(directory, "rolling.sqlite");
  const token = "rolling-summary-test-owner-token";
  const received = [];
  let store, api, client;
  t.after(async () => {
    await api?.close();
    await rm(directory, { recursive: true, force: true });
  });
  async function open() {
    store = new Store(database);
    api = createApi({ store, token, memories: store, retriever: new KeywordMemories(), logger: false,
      compressor: new RollingSummary(({ previous, sources }) => {
        received.push({ previous, sources });
        return previous?.text ?? sources[0].value.input;
      }, "rolling-summary", "1", 850),
      runtime: { async execute({ runId }) { return { protocol: 1, runId, output: "Acknowledged." }; } },
    });
    client = new HyperbotClient(await api.listen({ port: 0, host: "127.0.0.1" }), token);
  }
  function complete(botId, conversationId, input) {
    const { run } = store.enqueue(botId, conversationId, input, randomUUID(), localAdmin);
    const lease = store.claim();
    assert.equal(lease.id, run.id);
    store.finish(run.id, "succeeded", "Acknowledged.", null);
    store.releaseRunLease(lease);
    return run;
  }
  async function ask(conversationId) {
    const run = await client.sendMessage(conversationId, "Continue", randomUUID());
    assert.equal((await client.waitForRun(run.id, undefined, AbortSignal.timeout(5_000))).state, "succeeded");
    return client.runContext(run.id);
  }
  const anchor = "The oldest agreed code is ASPEN-8249.";
  await open();
  const bot = await client.createBot("Guide", "Use the history.");
  const conversation = await client.createConversation(bot.id);
  const isolated = await client.createConversation(bot.id);
  const earliest = complete(bot.id, conversation.id, anchor);
  for (let i = 0; i < 10; i++) complete(bot.id, conversation.id, `Progress note ${i}`);
  const first = await ask(conversation.id);
  assert.equal(first.fragments[0].sourceIds[0], earliest.id);
  assert.deepEqual(first.modelHistory.historySummaries, [anchor]);
  const repeated = await ask(conversation.id);
  assert.deepEqual(repeated.fragments[0], first.fragments[0]);
  assert.equal(received.length, 1, "reuse the native summary while the exact tail still fits");
  await api.close();
  await open();
  for (let i = 0; i < 31; i++) complete(bot.id, conversation.id, `Additional progress ${i}`);
  const next = await ask(conversation.id);
  assert.equal(received.at(-1).previous.text, anchor);
  assert.equal(next.fragments[0].sourceIds[0], earliest.id);
  assert.deepEqual(next.modelHistory.historySummaries, [anchor]);
  assert(next.estimatedTokens <= 850);
  assert.deepEqual(await client.runContext(first.runId), first);
  complete(bot.id, isolated.id, "Isolated chat");
  assert.equal((await ask(isolated.id)).modelHistory.historySummaries, undefined);
});


test("a short private reply follows the preceding assistant turn across a native tool continuation", { timeout: 40_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-followup-"));
  const calls = [];
  const upstream = createServer(async (request, response) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    calls.push(body.messages);
    const current = body.messages.findLast(({ role }) => role === "user")?.content;
    const previous = body.messages.at(-2);
    const accepted = current?.startsWith("好\n\n[Hyperbot dialogue context:");
    const toolResult = body.messages.findLast(({ role }) => role === "tool");
    let message = { role: "assistant", content: "已收到。" };
    if (current === "我想知道现在几点" || (typeof current === "string" && current.includes('"current_request":"我想知道现在几点"'))) {
      message.content = "要我查一下当前 UTC 时间吗？";
    } else if (accepted && toolResult) {
      message.content = "已经查到 UTC 时间。";
    } else if (accepted && previous?.content === "要我查一下当前 UTC 时间吗？") {
      message.content = null;
      message.tool_calls = [{ id: "get-utc", type: "function", function: { name: "get_utc_time", arguments: "{}" } }];
    }
    modelReply(response, body, message, { id: `followup-${calls.length}`, model: "followup-fixture" });
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const workerToken = "followup-worker-token-local";
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: "followup-fixture",
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${upstream.address().port}/v1`, HYPERBOT_MODEL_KEY: "loopback-fixture",
  }, "Hyperbot worker listening at ");
  const token = "followup-owner-token-local";
  const store = new Store(join(directory, "state.sqlite"));
  const api = createApi({ store, token, memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns(),
    runtime: new WorkerRuntime(new URL(worker.address), workerToken) });
  t.after(async () => {
    await api.close();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const client = new HyperbotClient(await api.listen({ port: 0, host: "127.0.0.1" }), token);
  const bot = await client.createBot("Guide", "Answer naturally.");
  await client.setBotTool(bot.id, "get_utc_time", true);
  const conversation = await client.createConversation(bot.id);
  const isolated = await client.createConversation(bot.id);
  const send = async (chat, text) => {
    const run = await client.sendMessage(chat.id, text, randomUUID());
    const result = await client.waitForRun(run.id, undefined, AbortSignal.timeout(12_000));
    assert.equal(result.state, "succeeded", worker.diagnostics());
    return result.output;
  };

  assert.equal(await send(conversation, "之前的事项已经完成"), "已收到。");
  assert.equal(await send(conversation, "我想知道现在几点"), "要我查一下当前 UTC 时间吗？");
  assert.equal(await send(conversation, "好"), "已经查到 UTC 时间。");
  assert.deepEqual(calls[2].slice(-3, -1).map(({ role, content }) => [role, content]), [
    ["user", "我想知道现在几点"], ["assistant", "要我查一下当前 UTC 时间吗？"],
  ]);
  assert.match(calls[2].at(-1).content, /^好\n\n.*Continue that offer/);
  assert(!calls[2].some(message => String(message.content).includes("之前的事项已经完成")));
  assert.match(calls[2][0].content, /immediately preceding assistant message/);
  assert.equal(calls[3].filter(message => message.content === "要我查一下当前 UTC 时间吗？").length, 1);
  assert(calls[3].some(({ role }) => role === "tool"));
  assert.equal(await send(isolated, "好"), "已收到。");
  assert(!calls[4].some(message => message.content === "要我查一下当前 UTC 时间吗？"));
});

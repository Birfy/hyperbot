import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { createApi } from "../apps/server/dist/api.js";
import { WorkerRuntime } from "../apps/server/dist/runtime.js";
import { Store } from "../apps/server/dist/store.js";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { modelReply } from "./support/openai.mjs";
import { start } from "./support/process.mjs";

test("Bot memory preserves provenance, scopes recall, and gates Agent Core proposals by owner approval", { timeout: 45_000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-memory-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const requests = [];
  const model = createServer(async (request, response) => {
    const parts = [];
    for await (const part of request) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts));
    const user = body.messages.find(({ role }) => role === "user")?.content;
    const context = user.startsWith("{") ? JSON.parse(user) : { current_request: user, bot_notes: [] };
    const tools = (body.tools ?? []).map(({ function: fn }) => fn.name);
    const hasResult = body.messages.some(({ role }) => role === "tool");
    requests.push({ ...context, tools, hasResult });
    const message = context.current_request.startsWith("提议保存") && !hasResult ? {
      role: "assistant", content: null, tool_calls: [{ id: "memory-proposal", type: "function",
        function: { name: "propose_bot_memory", arguments: JSON.stringify({ text: "正文使用短句" }) } }],
    } : { role: "assistant", content: "本轮结束。" };
    modelReply(response, body, message, { id: `memory-${requests.length}`, model: "memory-fixture" });
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => model.close(resolve)));
  const key = "memory-test-owner-token-local";
  const workerToken = "memory-test-worker-token-local";
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "workers/agent/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: "memory-fixture",
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, HYPERBOT_MODEL_KEY: "loopback-fixture",
  }, "Hyperbot worker listening at ");
  let app;
  t.after(async () => { await app?.close(); });
  async function open(retriever) {
    const store = new Store(join(folder, "hyperbot.sqlite"));
    app = createApi({ store, token: key, runtime: new WorkerRuntime(new URL(worker.address), workerToken),
      compressor: new RecentTurns(), memories: store, retriever });
    const base = await app.listen({ host: "127.0.0.1", port: 0 });
    return { base, admin: new HyperbotClient(base, key) };
  }
  let { base, admin } = await open(new KeywordMemories());
  const bot = await admin.createBot("Writer", "Write requested text.");
  const otherBot = await admin.createBot("Analyst", "Analyze numbers.");
  const user = await admin.currentUser();
  const otherUser = await admin.createUser("Reader");
  const appEntry = await admin.createApplication("Reader app", ["bots", "groups"]);
  const credential = await admin.issueAppCredential(appEntry.id, otherUser.id);
  const chat = await admin.createConversation(bot.id);
  const group = await admin.createGroup("Report group");
  await admin.addGroupMember(group.id, "bot", bot.id);
  await admin.addGroupMember(group.id, "user", otherUser.id);
  await admin.setBotTool(bot.id, "propose_bot_memory", true);
  const finish = (run) => admin.waitForRun(run.id, undefined, AbortSignal.timeout(9_000));
  const send = (conversation, text) => admin.sendMessage(conversation.id, text, randomUUID());

  const command = await send(chat, "记住我喜欢简报落款");
  assert.equal((await finish(command)).output, "已存为我的私有记忆。");
  assert.equal(requests.length, 0);
  const [fromChat] = await admin.listMemories(bot.id);
  assert.equal(fromChat.text, "我喜欢简报落款");
  assert.deepEqual(fromChat.createdFrom, { kind: "conversation", userId: user.id, runId: command.id, actionId: null });

  const shared = await admin.addMemory(bot.id, "用项目符号", { visibility: "shared", pinned: true, tags: ["格式", "格式"] });
  assert.deepEqual(shared.tags, ["格式"]);
  const personal = await admin.addMemory(bot.id, "把正文发给我", { tags: ["简报"] });
  await admin.addMemory(otherBot.id, "另一位 Bot 的记忆", { visibility: "shared", pinned: true });
  const edited = await admin.updateMemory(bot.id, personal.id, { text: "正文附来源", expectedVersion: 1, sourceRunId: command.id });
  assert.equal(edited.version, 2);
  assert.equal(edited.createdFrom.runId, null);
  assert.equal(edited.updatedFrom.runId, command.id);
  assert.ok(edited.createdAt && edited.updatedAt);
  await assert.rejects(admin.updateMemory(bot.id, personal.id, { pinned: true, expectedVersion: 1 }), { status: 409 });
  await assert.rejects(admin.updateMemory(otherBot.id, personal.id, { text: "wrong bot" }), { status: 404 });
  await assert.rejects(admin.addMemory(otherBot.id, "wrong source", { sourceRunId: command.id }), { status: 400 });
  await assert.rejects(admin.addMemory(bot.id, "bad scope", { visibility: "public" }), { status: 400 });

  await app.close();
  const postRestartCandidates = [];
  const keywords = new KeywordMemories();
  ({ base, admin } = await open({ retrieve(input, candidates) {
    postRestartCandidates.push(candidates);
    if (input === "检索器替换验证") return candidates.filter(({ id }) => id === edited.id).map(({ text }) => text);
    if (input.startsWith("记住：")) return [edited.text, ...keywords.retrieve(input, candidates)];
    return keywords.retrieve(input, candidates);
  } }));
  const peer = new HyperbotClient(base, credential);
  const newChat = await admin.createConversation(bot.id);
  assert.equal((await finish(await send(newChat, "请按简报格式撰写"))).state, "succeeded");
  assert.deepEqual(new Set(requests.at(-1).bot_notes), new Set([shared.text, fromChat.text, edited.text]));
  assert.equal(requests.at(-1).bot_notes[0], shared.text);
  assert.equal((await finish(await send(newChat, "检索器替换验证"))).state, "succeeded");
  assert.deepEqual(requests.at(-1).bot_notes, [edited.text]);

  const groupRun = await peer.postGroupMessage(group.id, { input: "记住：简报请按旧格式写", mentionedBotIds: [bot.id] }, randomUUID());
  assert.equal((await finish(groupRun.runs[0])).state, "succeeded");
  assert.deepEqual(requests.at(-1).bot_notes, [shared.text]);
  assert.deepEqual(postRestartCandidates.at(-1).map(({ id }) => id), [shared.id]);
  assert(!requests.at(-1).tools.includes("propose_bot_memory"));
  assert.equal((await admin.listMemories(bot.id)).length, 3);
  await assert.rejects(peer.listMemories(bot.id), { status: 404 });
  await assert.rejects(peer.updateMemory(bot.id, shared.id, { text: "unauthorized" }), { status: 404 });

  async function proposal(text, decision) {
    const run = await send(newChat, text);
    const signal = AbortSignal.timeout(8_000);
    let action;
    while (!action) {
      [action] = await admin.listActions(run.id);
      if (!action) await sleep(30, undefined, { signal });
    }
    assert.equal(action.toolName, "propose_bot_memory");
    assert.deepEqual(action.parameters, { text: "正文使用短句" });
    assert(!(await admin.listMemories(bot.id)).some(({ text }) => text === action.parameters.text));
    const resolved = await admin.resolveAction(action.id, { decision });
    assert.deepEqual(await admin.resolveAction(action.id, { decision }), resolved);
    assert.equal((await finish(run)).state, "succeeded");
    return { run, action };
  }
  await proposal("提议保存偏好，拒绝用例", "deny");
  const accepted = await proposal("提议保存偏好，同意用例", "approve");
  const saved = (await admin.listMemories(bot.id)).filter(({ text }) => text === "正文使用短句");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].visibility, "private");
  assert.deepEqual(saved[0].createdFrom, { kind: "agent", userId: user.id, runId: accepted.run.id, actionId: accepted.action.id });

  const forgotten = await send(chat, `忘掉：${fromChat.text}`);
  assert.equal((await finish(forgotten)).output, "已删除这条记忆。");
  await admin.deleteMemory(bot.id, edited.id);
  const history = await admin.memoryHistory(bot.id, edited.id);
  assert.deepEqual(history.map(({ version, operation }) => [version, operation]), [[1, "created"], [2, "updated"], [3, "deleted"]]);
  assert.equal(history[1].source.runId, command.id);
  assert.equal((await admin.memoryHistory(bot.id, fromChat.id)).at(-1).source.runId, forgotten.id);
  assert.equal((await finish(await send(chat, "请按简报格式撰写"))).state, "succeeded");
  assert.deepEqual(requests.at(-1).bot_notes, [shared.text]);
  assert.deepEqual(requests.at(-1).prior_turns, []);
});

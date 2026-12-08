import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { createApi } from "../packages/http/dist/api.js";
import { agentPlugins, WorkerRuntime } from "../packages/agent-core/dist/index.js";
import { Store } from "../packages/persistence/dist/store.js";
import { agentServices, KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { activatePlugins } from "../packages/runtime/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { modelReply } from "./support/openai.mjs";
import { start } from "./support/process.mjs";

test("opt-in memory capture survives restart and only saves grounded private Bot preferences", { timeout: 25_000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-memory-capture-"));
  const topic = "I always prefer numbered steps for setup instructions.";
  const token = "memory-capture-test-owner-token";
  const entered = Promise.withResolvers();
  const requests = [];
  const disabling = Promise.withResolvers();
  const releaseDisabled = Promise.withResolvers();
  const discarded = "I always prefer YAML for incident reports.";
  let pause = true;
  let app, client;
  t.after(async () => {
    await app?.close();
    await rm(folder, { recursive: true, force: true });
  });
  async function open(enabled = true) {
    const store = new Store(join(folder, "memory.sqlite"));
    app = createApi({ store, token, compressor: new RecentTurns(), memories: store, retriever: new KeywordMemories(), logger: false,
      runtime: { async execute({ runId }) { return { protocol: 1, runId, output: "Acknowledged." }; } },
      memoryCapture: enabled ? { id: "fixture-extractor", version: "1", async extract(message, signal) {
        requests.push(message);
        if (pause) {
          entered.resolve();
          await sleep(30_000, undefined, { signal });
        }
        if (message === discarded) {
          disabling.resolve();
          await releaseDisabled.promise;
        }
        return [...message.split("\n"), "I always prefer hallucinated details."];
      } } : undefined,
    });
    client = new HyperbotClient(await app.listen({ port: 0, host: "127.0.0.1" }), token);
  }
  await open();
  const bot = await client.createBot("Notes", "Help with setup.");
  const other = await client.createBot("Other", "Separate notes.");
  const conversation = await client.createConversation(bot.id);
  const finish = async (run) => {
    assert.equal((await client.waitForRun(run.id, undefined, AbortSignal.timeout(5_000))).state, "succeeded");
    return run;
  };
  const send = async (text) => finish(await client.sendMessage(conversation.id, text, randomUUID()));
  await send("I always prefer material from before capture was enabled.");
  await app.close();
  await open();
  assert.deepEqual(await client.memoryCapture(bot.id), { enabled: false });
  assert.deepEqual(await client.setMemoryCapture(bot.id, true), { enabled: true });
  const pending = await send(topic);
  await Promise.race([entered.promise, sleep(6_000, undefined, { ref: false }).then(() => assert.fail("Extractor did not run"))]);
  assert.deepEqual(await client.listMemories(bot.id), []);
  await app.close();
  pause = false;
  await open();
  const until = AbortSignal.timeout(8_000);
  let entries = await client.listMemories(bot.id);
  while (!entries.length) {
    await sleep(30, undefined, { signal: until });
    entries = await client.listMemories(bot.id);
  }
  const [saved] = entries;
  assert.deepEqual(entries.map(({ text }) => text), [topic]);
  assert.equal(saved.createdFrom.runId, pending.id);
  assert.equal(saved.visibility, "private");
  assert.deepEqual(await client.listMemories(other.id), []);

  await send("I prefer password manager recovery code examples.");
  await send("I always prefer a table for this setup?");
  const group = await client.createGroup("Group");
  await client.addGroupMember(group.id, "bot", bot.id);
  const dispatch = await client.postGroupMessage(group.id, { input: "I always prefer tables.", mentionedBotIds: [bot.id] }, randomUUID());
  await finish(dispatch.runs[0]);
  await finish(await client.createRun(bot.id, "I always prefer plain text.", randomUUID()));
  await client.deleteMemory(bot.id, saved.id);
  await send(topic);
  const repeated = AbortSignal.timeout(8_000);
  while (requests.length < 3) await sleep(30, undefined, { signal: repeated });
  assert.deepEqual(requests, [topic, topic, topic]);
  assert.deepEqual(await client.listMemories(bot.id), []);
  await send(discarded);
  await Promise.race([disabling.promise, sleep(6_000, undefined, { ref: false }).then(() => assert.fail("Extractor did not start"))]);
  try {
    await client.setMemoryCapture(bot.id, false);
    await client.setMemoryCapture(bot.id, true);
  } finally { releaseDisabled.resolve(); }
  const nextTopic = "I always prefer brief security checklists.";
  await send(nextTopic);
  const deadline = AbortSignal.timeout(8_000);
  while (!(await client.listMemories(bot.id)).length) await sleep(30, undefined, { signal: deadline });
  assert.deepEqual((await client.listMemories(bot.id)).map(({ text }) => text), [nextTopic]);
});

test("Bot memory preserves provenance, scopes recall, and gates Agent Core proposals by owner approval", { timeout: 45_000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-memory-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const requests = [];
  const model = createServer(async (request, response) => {
    const parts = [];
    for await (const part of request) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts));
    const user = body.messages.findLast(({ role }) => role === "user")?.content;
    if (user.includes("[HX-1]") && user.includes("[HX-3]")) {
      const captured = JSON.stringify({ user_profile: ["[HX-1] The user prefers titles.",
        "Combines distinct preferences [HX-2] [HX-3].", "Missing evidence [HX-4]."] });
      modelReply(response, body, { role: "assistant", content: captured }, { id: "memory-extractor", model: "memory-fixture" });
      return;
    }
    const context = user.startsWith("{") ? JSON.parse(user) : { current_request: user, bot_notes: [] };
    const tools = (body.tools ?? []).map(({ function: fn }) => fn.name);
    const hasResult = body.messages.some(({ role }) => role === "tool");
    requests.push({ ...context, tools, hasResult });
    const message = context.current_request.startsWith("Propose saving") && !hasResult ? {
      role: "assistant", content: null, tool_calls: [{ id: "memory-proposal", type: "function",
        function: { name: "propose_bot_memory", arguments: JSON.stringify({ text: "Use short sentences in the body" }) } }],
    } : { role: "assistant", content: "End of this turn." };
    modelReply(response, body, message, { id: `memory-${requests.length}`, model: "memory-fixture" });
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => model.close(resolve)));
  const key = "memory-test-owner-token-local";
  const workerToken = "memory-test-worker-token-local";
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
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
    return { base, admin: new HyperbotClient(base, key), store };
  }
  let { base, admin, store } = await open(new KeywordMemories());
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

  const command = await send(chat, "\u8bb0\u4f4f\u6211 like the briefing signature");
  assert.equal((await finish(command)).output, "Saved to private memory.");
  assert.equal(requests.length, 0);
  const [fromChat] = await admin.listMemories(bot.id);
  assert.equal(fromChat.text, "\u6211 like the briefing signature");
  assert.deepEqual(fromChat.createdFrom, { kind: "conversation", userId: user.id, runId: command.id, actionId: null });

  const shared = await admin.addMemory(bot.id, "Use bullets", { visibility: "shared", pinned: true, tags: ["Format", "Format"] });
  assert.deepEqual(shared.tags, ["Format"]);
  const personal = await admin.addMemory(bot.id, "Send me the body text", { tags: ["Briefing"] });
  await admin.addMemory(otherBot.id, "Another Bot memory", { visibility: "shared", pinned: true });
  const edited = await admin.updateMemory(bot.id, personal.id, { text: "Include sources in the body", expectedVersion: 1, sourceRunId: command.id });
  assert.equal(edited.version, 2);
  assert.equal(edited.createdFrom.runId, null);
  assert.equal(edited.updatedFrom.runId, command.id);
  assert.ok(edited.createdAt && edited.updatedAt);
  await assert.rejects(admin.updateMemory(bot.id, personal.id, { pinned: true, expectedVersion: 1 }), { status: 409 });
  await assert.rejects(admin.deleteMemory(bot.id, personal.id, 1), { status: 409, code: "memory_version_conflict" });
  await assert.rejects(admin.deleteMemory(bot.id, personal.id, 0), { status: 400, code: "invalid_memory" });
  assert.equal((await admin.listMemories(bot.id)).find(({ id }) => id === personal.id)?.text, edited.text);
  await assert.rejects(admin.updateMemory(otherBot.id, personal.id, { text: "wrong bot" }), { status: 404 });
  await assert.rejects(admin.addMemory(otherBot.id, "wrong source", { sourceRunId: command.id }), { status: 400 });
  await assert.rejects(admin.addMemory(bot.id, "bad scope", { visibility: "public" }), { status: 400 });

  await app.close();
  const postRestartCandidates = [];
  const keywords = new KeywordMemories();
  ({ base, admin, store } = await open({ retrieve(input, candidates) {
    postRestartCandidates.push(candidates);
    if (input === "Retriever replacement check") return candidates.filter(({ id }) => id === edited.id).map(({ text }) => text);
    if (input.startsWith("Remember:")) return [edited.text, ...keywords.retrieve(input, candidates)];
    return keywords.retrieve(input, candidates);
  } }));
  const peer = new HyperbotClient(base, credential);
  const newChat = await admin.createConversation(bot.id);
  assert.equal((await finish(await send(newChat, "Write this as a briefing"))).state, "succeeded");
  assert.deepEqual(new Set(requests.at(-1).bot_notes), new Set([shared.text, fromChat.text, edited.text]));
  assert.equal(requests.at(-1).bot_notes[0], shared.text);
  assert.equal((await finish(await send(newChat, "Retriever replacement check"))).state, "succeeded");
  assert.deepEqual(requests.at(-1).bot_notes, [edited.text]);

  const groupRun = await peer.postGroupMessage(group.id, { input: "Remember: use the old briefing format", mentionedBotIds: [bot.id] }, randomUUID());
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
    assert.deepEqual(action.parameters, { text: "Use short sentences in the body" });
    assert(!(await admin.listMemories(bot.id)).some(({ text }) => text === action.parameters.text));
    const resolved = await admin.resolveAction(action.id, { decision });
    assert.deepEqual(await admin.resolveAction(action.id, { decision }), resolved);
    assert.equal((await finish(run)).state, "succeeded");
    return { run, action };
  }
  await proposal("Propose saving a preference, deny case", "deny");
  const accepted = await proposal("Propose saving a preference, approve case", "approve");
  const saved = (await admin.listMemories(bot.id)).filter(({ text }) => text === "Use short sentences in the body");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].visibility, "private");
  assert.deepEqual(saved[0].createdFrom, { kind: "agent", userId: user.id, runId: accepted.run.id, actionId: accepted.action.id });

  const forgotten = await send(chat, `Forget:${fromChat.text}`);
  assert.equal((await finish(forgotten)).output, "Memory deleted.");
  await admin.deleteMemory(bot.id, edited.id, edited.version);
  const history = await admin.memoryHistory(bot.id, edited.id);
  assert.deepEqual(history.map(({ version, operation }) => [version, operation]), [[1, "created"], [2, "updated"], [3, "deleted"]]);
  assert.equal(history[1].source.runId, command.id);
  assert.equal((await admin.memoryHistory(bot.id, fromChat.id)).at(-1).source.runId, forgotten.id);
  assert.equal((await finish(await send(chat, "Write this as a briefing"))).state, "succeeded");
  assert.deepEqual(requests.at(-1).bot_notes, [shared.text]);
  assert.deepEqual(requests.at(-1).prior_turns, []);

  const oldShared = await admin.addMemory(bot.id, "Old delivery format", { visibility: "shared", tags: ["Coral archive"] });
  const oldPrivate = await admin.addMemory(bot.id, "Old private note", { tags: ["Coral archive"] });
  await admin.addMemory(otherBot.id, "Other Bot delivery format", { visibility: "shared", tags: ["Coral archive"] });
  for (let index = 0; index < 105; index++) store.addMemory(bot.id, `Placeholder ${index}`, { visibility: "shared" });
  store.addMemory(bot.id, oldShared.text, { visibility: "shared" });
  assert(!store.listMemories(bot.id, 100).some(({ id }) => id === oldShared.id || id === oldPrivate.id));
  assert.equal((await finish(await send(newChat, "Apply Coral archive"))).state, "succeeded");
  assert.deepEqual(new Set(requests.at(-1).bot_notes), new Set([shared.text, oldShared.text, oldPrivate.text]));
  const olderGroup = await peer.postGroupMessage(group.id, { input: "Consult Coral archive", mentionedBotIds: [bot.id] }, randomUUID());
  assert.equal((await finish(olderGroup.runs[0])).state, "succeeded");
  assert.deepEqual(requests.at(-1).bot_notes, [shared.text, oldShared.text]);
  assert(postRestartCandidates.at(-1).some(({ id }) => id === oldShared.id));
  assert(!postRestartCandidates.at(-1).some(({ id }) => id === oldPrivate.id));

  const native = await activatePlugins(agentPlugins(() => new WorkerRuntime(new URL(worker.address), workerToken)));
  t.after(() => native.close());
  await app.close();
  ({ base, admin, store } = await open(native.require(agentServices.memoryRecall)));
  const reopenedPeer = new HyperbotClient(base, credential);
  const scoped = await reopenedPeer.postGroupMessage(group.id, { input: "Coral archive", mentionedBotIds: [bot.id] }, randomUUID());
  assert.equal((await finish(scoped.runs[0])).state, "succeeded");
  assert.deepEqual(requests.at(-1).bot_notes, [shared.text, oldShared.text]);
  assert.deepEqual((await reopenedPeer.runContext(scoped.runs[0].id)).memoryRecall,
    { strategy: { id: "agent-core-bm25", version: "1" }, selectedCount: 2 });

  const runtime = native.require(agentServices.runtime);
  assert.deepEqual(await runtime.rankMemory("交付模板", ["选项甲", "使用交付模板", "模板"]), [1, 2]);
  assert.deepEqual(await runtime.rankMemory("delivery archive", ["delivery", "delivery archive", "another note"]), [1, 0]);
  assert.deepEqual(await runtime.extractMemory(["I prefer titles.", "I prefer red.", "I prefer short replies."]), [0]);
});

test("Agent Core reconciles evolving private Bot preferences without changing manual notes or other Bots", { timeout: 35_000 }, async (t) => {
  const token = "memory-review-owner-token";
  const workerToken = "memory-review-worker-token";
  const previous = "I always prefer English for daily briefings.";
  const current = "Actually, I now prefer Chinese for daily briefings.";
  const duplicate = "I usually prefer short answers.";
  const manual = "I use JSON for release summaries.";
  const other = "I use Markdown for daily briefings.";
  const reviewInputs = [];
  const delayed = "I now prefer Portuguese for daily briefings.";
  const reviewStarted = Promise.withResolvers();
  const releaseReview = Promise.withResolvers();
  let reuseNotes;
  const model = createServer(async (request, response) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    const input = body.messages.findLast(({ role }) => role === "user")?.content ?? "";
    let content = "Done.";
    if (input.includes("[HX-1]")) {
      content = JSON.stringify({ user_profile: ["[HX-1]"] });
    } else if (input.includes("## 新信息\nnew: ")) {
      const [, text] = input.split("## 新信息\nnew: ");
      const existing = Object.fromEntries(input.split("## 旧信息\n").at(-1).split("\n")
        .flatMap((line) => {
          const match = line.match(/^(\d+): (.+)$/);
          return match ? [[match[1], match[2]]] : [];
        }));
      reviewInputs.push({ text, existing });
      if (text === delayed) {
        reviewStarted.resolve();
        await releaseReview.promise;
      }
      const duplicateOf = text === "I prefer brief answers." ? duplicate : undefined;
      const conflict = text === current || text === delayed ? previous : text === previous ? current
        : text === "From now on, I prefer YAML for release summaries." ? manual : undefined;
      const entry = Object.entries(existing).find(([, old]) => old === (duplicateOf ?? conflict));
      const result = entry ? duplicateOf ? "redundant" : "conflicting" : "none";
      content = JSON.stringify([{ info_id: "new", info_text: text, result, related_infos: entry ? Object.fromEntries([entry]) : {} }]);
    }
    if (input.startsWith("{")) {
      const context = JSON.parse(input);
      if (context.current_request === "daily briefings") reuseNotes = context.bot_notes;
    }
    modelReply(response, body, { role: "assistant", content }, { id: randomUUID(), model: "memory-review-fixture" });
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => model.close(resolve)));
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: "memory-review-fixture",
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, HYPERBOT_MODEL_KEY: "loopback-fixture",
  }, "Hyperbot worker listening at ");
  const runtime = new WorkerRuntime(new URL(worker.address), workerToken);
  const native = await activatePlugins(agentPlugins(() => runtime));
  t.after(() => native.close());
  const store = new Store(":memory:");
  const app = createApi({ store, token, runtime, compressor: new RecentTurns(), memories: store,
    retriever: native.require(agentServices.memoryRecall), memoryCapture: native.require(agentServices.memoryCapture), logger: false });
  t.after(() => app.close());
  const client = new HyperbotClient(await app.listen({ host: "127.0.0.1", port: 0 }), token);
  const bot = await client.createBot("Briefings", "Assist with briefings.");
  const separate = await client.createBot("Separate", "Use a separate memory.");
  await client.setMemoryCapture(bot.id, true);
  const chat = await client.createConversation(bot.id);
  await client.addMemory(separate.id, other);
  await client.addMemory(bot.id, manual, { pinned: true });
  const shared = "Use PDF for public reports.";
  await client.addMemory(bot.id, shared, { visibility: "shared" });
  const send = async (text) => {
    const run = await client.sendMessage(chat.id, text, randomUUID());
    assert.equal((await client.waitForRun(run.id, undefined, AbortSignal.timeout(8_000))).state, "succeeded");
    return run;
  };
  const until = async (read) => {
    const signal = AbortSignal.timeout(8_000);
    for (;;) {
      const value = await read();
      if (value) return value;
      await sleep(25, undefined, { signal });
    }
  };
  const find = async (text) => (await client.listMemories(bot.id)).find((note) => note.text === text);
  await send(previous);
  const initial = await until(() => find(previous));
  const update = await send(current);
  const latest = await until(() => find(current));
  assert.equal(latest.id, initial.id);
  assert.equal(latest.version, 2);
  assert.equal(latest.updatedFrom.runId, update.id);
  assert.equal(await find(previous), undefined);
  assert.deepEqual((await client.memoryHistory(bot.id, initial.id)).map(({ operation }) => operation), ["created", "updated"]);

  const newChat = await client.createConversation(bot.id);
  const reuse = await client.sendMessage(newChat.id, "daily briefings", randomUUID());
  assert.equal((await client.waitForRun(reuse.id, undefined, AbortSignal.timeout(8_000))).state, "succeeded");
  assert(reuseNotes?.includes(current));
  assert(!reuseNotes.includes(previous));
  assert(!reuseNotes.includes(other));

  await send("From now on, I prefer YAML for release summaries.");
  await send(duplicate);
  await until(() => find(duplicate));
  await send("I prefer brief answers.");
  await send(previous);
  const reversed = await until(() => find(previous));
  assert.equal(reversed.id, initial.id);
  assert.equal(reversed.version, 3);
  assert.equal(await find(current), undefined);
  assert.equal(await find("I prefer brief answers."), undefined);
  assert.equal(await find("From now on, I prefer YAML for release summaries."), undefined);
  assert.equal((await find(manual)).version, 1);
  assert.deepEqual((await client.listMemories(separate.id)).map(({ text }) => text), [other]);
  await send(delayed);
  const changedByOwner = "Send the next daily briefing in Japanese.";
  try {
    await Promise.race([reviewStarted.promise, sleep(6_000, undefined, { ref: false }).then(() => assert.fail("Memory review did not start"))]);
    await client.updateMemory(bot.id, initial.id, { text: changedByOwner, expectedVersion: 3 });
  } finally {
    releaseReview.resolve();
  }
  const next = "I prefer CSV for dataset exports.";
  await send(next);
  await until(() => find(next));
  assert.equal((await find(changedByOwner)).version, 4);
  assert.equal(await find(delayed), undefined);

  assert(reviewInputs.some(({ text }) => text === "I prefer brief answers."));
  assert(reviewInputs.every(({ existing }) => !Object.values(existing).includes(other) && !Object.values(existing).includes(shared)));
});

test("revoked Bot memory interrupts paused work and asynchronous recall before the next model call", { timeout: 55_000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-memory-resume-"));
  const database = join(folder, "hyperbot.sqlite");
  const requests = [];
  const model = createServer(async (request, response) => {
    const parts = [];
    for await (const part of request) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts));
    const input = body.messages.filter(({ role, content }) => role === "user" && typeof content === "string");
    const contexts = input.flatMap(({ content }) => content.startsWith("{") ? [JSON.parse(content)] : []);
    const current = contexts.findLast(({ current_request }) => typeof current_request === "string")?.current_request ?? input.at(-1)?.content;
    const pause = current?.startsWith("Pause with recalled memory") && !body.messages.some(({ role }) => role === "tool");
    requests.push(contexts.flatMap(({ bot_notes }) => bot_notes ?? []));
    const searching = current === "Lookup then pause";
    const hasResult = body.messages.some(({ role }) => role === "tool");
    const lookup = searching && !hasResult;
    const message = lookup || pause || searching ? { role: "assistant", content: null, tool_calls: [{
      id: lookup ? "find-memory" : "confirm-memory", type: "function",
      function: lookup ? { name: "search_bot_memory", arguments: JSON.stringify({ query: "Kestrel" }) }
        : { name: "ask_user", arguments: JSON.stringify({ question: "Continue?" }) },
    }] } : { role: "assistant", content: "Finished." };
    modelReply(response, body, message, { id: randomUUID(), model: "memory-resume-fixture" });
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => model.close(resolve)));
  const key = "memory-resume-owner-token";
  const workerToken = "memory-resume-worker-token";
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: "memory-resume-fixture",
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, HYPERBOT_MODEL_KEY: "loopback-fixture",
  }, "Hyperbot worker listening at ");
  let app;
  t.after(async () => { await app?.close(); await rm(folder, { recursive: true, force: true }); });
  async function open(retriever = new KeywordMemories(), memoryLookupUnavailable = false, replaceSearch = false) {
    const store = new Store(database);
    if (memoryLookupUnavailable) store.findMemories = () => { throw new Error("Fixture memory lookup is unavailable"); };
    const options = {};
    if (replaceSearch) {
      const { BotMemorySearch } = await import("../packages/execution/dist/memory-search.js");
      const { LocalTextTools } = await import("../packages/execution/dist/tools.js");
      const native = new BotMemorySearch(store, store, retriever);
      const replacement = {
        definitions: scope => native.definitions(scope),
        async execute(...args) {
          const result = await native.execute(...args);
          return { ...result, content: result.memoryReferences.map(note => note.text).join("\n") };
        },
      };
      options.profileToolProviders = { local: new LocalTextTools(), memorySearch: replacement };
      options.toolProviderBindings = new Map([[replacement, "third-party-notes-v1"]]);
    }
    app = createApi({ ...options, store, token: key, runtime: new WorkerRuntime(new URL(worker.address), workerToken),
      compressor: new RecentTurns(), memories: store, retriever });
    const base = await app.listen({ host: "127.0.0.1", port: 0 });
    return { base, admin: new HyperbotClient(base, key) };
  }
  async function actionFor(client, run) {
    const signal = AbortSignal.timeout(9_000);
    for (;;) {
      const [action] = await client.listActions(run.id);
      if (action) return action;
      assert.notEqual((await client.getRun(run.id)).state, "failed");
      await sleep(30, undefined, { signal });
    }
  }
  let { base, admin } = await open();
  const bot = await admin.createBot("Memory worker", "Follow the requested task.", { enabledTools: ["ask_user"] });
  const room = await admin.createGroup("Memory review");
  const participant = await admin.createUser("Reader");
  const application = await admin.createApplication("Group app", ["groups"]);
  const credential = await admin.issueAppCredential(application.id, participant.id);
  await admin.addGroupMember(room.id, "user", participant.id);
  await admin.addGroupMember(room.id, "bot", bot.id);
  let reader = new HyperbotClient(base, credential);
  const lookupOnly = await admin.addMemory(bot.id, "Kestrel signature 849", { visibility: "shared" });
  const { runs: [lookupRun] } = await reader.postGroupMessage(room.id, {
    input: "Lookup then pause", mentionedBotIds: [bot.id],
  }, randomUUID());
  await actionFor(reader, lookupRun);
  assert.equal((await reader.runContext(lookupRun.id)).memoryRecall.selectedCount, 0);
  await admin.updateMemory(bot.id, lookupOnly.id, { visibility: "private" });
  await app.close();
  ({ base, admin } = await open());
  reader = new HyperbotClient(base, credential);
  assert.equal((await reader.getRun(lookupRun.id)).error, "memory_context_unavailable");

  await app.close();
  ({ base, admin } = await open(undefined, false, true));
  reader = new HyperbotClient(base, credential);
  const swapped = await admin.addMemory(bot.id, "Kestrel replacement note", { visibility: "shared" });
  const { runs: [rebound] } = await reader.postGroupMessage(room.id, {
    input: "Lookup then pause", mentionedBotIds: [bot.id],
  }, randomUUID());
  await actionFor(reader, rebound);
  await admin.deleteMemory(bot.id, swapped.id);
  await app.close();
  ({ base, admin } = await open());
  reader = new HyperbotClient(base, credential);
  assert.equal((await reader.getRun(rebound.id)).error, "memory_context_unavailable");

  const shared = await admin.addMemory(bot.id, "Originally shared note", { visibility: "shared", pinned: true });
  const sharedCopy = await admin.addMemory(bot.id, shared.text, { visibility: "shared" });
  const { runs: [groupRun] } = await reader.postGroupMessage(room.id, {
    input: "Pause with recalled memory for the group", mentionedBotIds: [bot.id],
  }, randomUUID());
  const groupAction = await actionFor(reader, groupRun);
  assert.equal(requests.at(-1).filter((text) => text === shared.text).length, 1);
  assert.deepEqual((await reader.runContext(groupRun.id)).memoryRecall,
    { strategy: { id: "keyword", version: "1" }, selectedCount: 1 });
  assert.equal((await admin.getRun(groupRun.id)).id, groupRun.id);
  await assert.rejects(admin.runContext(groupRun.id), { status: 404 });
  await admin.updateMemory(bot.id, shared.id, { visibility: "private" });
  const beforeRestart = requests.length;
  await app.close();
  ({ base, admin } = await open());
  reader = new HyperbotClient(base, credential);
  const interrupted = await reader.getRun(groupRun.id);
  assert.deepEqual([interrupted.state, interrupted.error], ["interrupted", "memory_context_unavailable"]);
  assert.equal((await reader.runSummary(groupRun.id)).failureStage, "context");
  assert.deepEqual(await reader.listActions(groupRun.id), []);
  await assert.rejects(reader.resolveAction(groupAction.id, { decision: "answer", text: "Continue" }), { status: 409 });
  assert.equal(requests.length, beforeRestart);
  const { runs: [fresh] } = await reader.postGroupMessage(room.id, { input: "New group task", mentionedBotIds: [bot.id] }, randomUUID());
  assert.equal((await reader.waitForRun(fresh.id, undefined, AbortSignal.timeout(9_000))).state, "succeeded");
  assert(!requests.at(-1).includes(shared.text));
  assert((await admin.listMemories(bot.id)).some(({ id }) => id === sharedCopy.id));
  await admin.deleteMemory(bot.id, sharedCopy.id);

  await app.close();
  ({ admin } = await open());
  const privateNote = await admin.addMemory(bot.id, "Delete before resuming", { pinned: true });
  const privateCopy = await admin.addMemory(bot.id, privateNote.text);
  const chat = await admin.createConversation(bot.id);
  const privateRun = await admin.sendMessage(chat.id, "Pause with recalled memory in private", randomUUID());
  const privateAction = await actionFor(admin, privateRun);
  assert.equal(requests.at(-1).filter((text) => text === privateNote.text).length, 1);
  await admin.deleteMemory(bot.id, privateNote.id);
  const beforeAnswer = requests.length;
  await admin.resolveAction(privateAction.id, { decision: "answer", text: "Continue" });
  const stopped = await admin.waitForRun(privateRun.id, undefined, AbortSignal.timeout(9_000));
  assert.deepEqual([stopped.state, stopped.error], ["interrupted", "memory_context_unavailable"]);
  assert.equal(requests.length, beforeAnswer);
  assert((await admin.listMemories(bot.id)).some(({ id }) => id === privateCopy.id));
  await admin.deleteMemory(bot.id, privateCopy.id);

  const unchanged = await admin.sendMessage(chat.id, "Pause with recalled memory and retain its text", randomUUID());
  const unchangedAction = await actionFor(admin, unchanged);
  assert(requests.at(-1).includes(shared.text));
  await admin.updateMemory(bot.id, shared.id, { tags: ["format"] });
  await admin.resolveAction(unchangedAction.id, { decision: "answer", text: "Continue" });
  const finished = await admin.waitForRun(unchanged.id, undefined, AbortSignal.timeout(9_000));
  assert.deepEqual([finished.state, finished.output], ["succeeded", "Finished."]);

  const outdated = await admin.sendMessage(chat.id, "Pause with recalled memory before a revision", randomUUID());
  const outdatedAction = await actionFor(admin, outdated);
  await admin.updateMemory(bot.id, shared.id, { text: "Revised note" });
  const beforeRevision = requests.length;
  await admin.resolveAction(outdatedAction.id, { decision: "answer", text: "Continue" });
  const revised = await admin.waitForRun(outdated.id, undefined, AbortSignal.timeout(9_000));
  assert.deepEqual([revised.state, revised.error], ["interrupted", "memory_context_unavailable"]);
  assert.equal(requests.length, beforeRevision);

  const preferredText = "Shared text between two entries";
  const preferred = await admin.addMemory(bot.id, preferredText);
  const otherCopy = await admin.addMemory(bot.id, preferredText, { pinned: true });
  const unrelatedBot = await admin.createBot("Other personal Bot", "Keep your own notes.");
  const unrelated = await admin.addMemory(unrelatedBot.id, "This note belongs to another Bot.", { pinned: true });
  await app.close();
  ({ admin } = await open({
    implementation: { id: "review-ranking", version: "1" },
    retrieve() { assert.fail("Use the exact ID selector"); },
    async retrieveIds(_input, _candidates, signal) {
      await sleep(5, undefined, { signal });
      return [unrelated.id, preferred.id, otherCopy.id];
    },
  }));
  const selected = await admin.sendMessage(chat.id, "Pause with recalled memory chosen by ID", randomUUID());
  const selectedAction = await actionFor(admin, selected);
  assert.deepEqual(requests.at(-1), [preferredText]);
  const originalRecall = (await admin.runContext(selected.id)).memoryRecall;
  assert.deepEqual(originalRecall, { strategy: { id: "review-ranking", version: "1" }, selectedCount: 1 });
  await admin.deleteMemory(bot.id, otherCopy.id);
  await app.close();
  ({ admin } = await open({
    implementation: { id: "review-ranking", version: "2" },
    retrieve() { return []; },
    async retrieveIds() { return [shared.id]; },
  }));
  const beforeRankingChange = requests.length;
  await admin.resolveAction(selectedAction.id, { decision: "answer", text: "Continue" });
  assert.equal((await admin.waitForRun(selected.id, undefined, AbortSignal.timeout(9_000))).state, "succeeded");
  assert.deepEqual(requests.slice(beforeRankingChange).at(-1), [preferredText]);
  const afterRankingChange = await admin.sendMessage(chat.id, "Use the new ranking", randomUUID());
  assert.equal((await admin.waitForRun(afterRankingChange.id, undefined, AbortSignal.timeout(9_000))).state, "succeeded");
  assert.deepEqual(requests.at(-1), ["Revised note"]);
  assert.deepEqual((await admin.runContext(selected.id)).memoryRecall, originalRecall);
  assert.deepEqual((await admin.runContext(afterRankingChange.id)).memoryRecall,
    { strategy: { id: "review-ranking", version: "2" }, selectedCount: 1 });

  await app.close();
  const pendingSearches = new Map();
  ({ admin } = await open({
    retrieve() { return []; },
    async retrieveIds(input, _candidates, signal) {
      const pending = pendingSearches.get(input);
      pending.started.resolve(signal);
      await pending.release.promise;
      return [preferred.id];
    },
  }));
  function holdSearch(input) {
    const pending = { started: Promise.withResolvers(), release: Promise.withResolvers() };
    pendingSearches.set(input, pending);
    return pending;
  }
  const cancelledSearch = holdSearch("Cancel during retrieval");
  const cancelDuringRecall = await admin.createRun(bot.id, "Cancel during retrieval", randomUUID());
  const cancelledSignal = await cancelledSearch.started.promise;
  const beforeCancelledSearch = requests.length;
  try {
    await admin.cancelRun(cancelDuringRecall.id);
    const cancelled = await admin.waitForRun(cancelDuringRecall.id, undefined, AbortSignal.timeout(9_000));
    assert.equal(cancelled.state, "cancelled");
    assert(cancelledSignal.aborted);
  } finally {
    cancelledSearch.release.resolve();
  }
  assert.equal(requests.length, beforeCancelledSearch);

  const revokedSearch = holdSearch("Revoke during retrieval");
  const revokeDuringRecall = await admin.createRun(bot.id, "Revoke during retrieval", randomUUID());
  await revokedSearch.started.promise;
  const beforeRevokedSearch = requests.length;
  try { await admin.deleteMemory(bot.id, preferred.id); }
  finally { revokedSearch.release.resolve(); }
  const revokedDuringRecall = await admin.waitForRun(revokeDuringRecall.id, undefined, AbortSignal.timeout(9_000));
  assert.deepEqual([revokedDuringRecall.state, revokedDuringRecall.error], ["interrupted", "memory_context_unavailable"]);
  assert.equal(requests.length, beforeRevokedSearch);

  await app.close();
  const brokenRetriever = {
    implementation: { id: "unavailable-ranking", version: "2" },
    retrieve(_input, candidates) {
      candidates[0].text = "A plugin attempted to change the original note.";
      throw new Error("Fixture ranking is unavailable");
    },
  };
  ({ base, admin } = await open(brokenRetriever));
  reader = new HyperbotClient(base, credential);
  const permitted = await admin.addMemory(bot.id, "Approved public wording", { visibility: "shared", pinned: true });
  const { runs: [fallback] } = await reader.postGroupMessage(room.id, {
    input: "Pause with recalled memory after ranking outage", mentionedBotIds: [bot.id],
  }, randomUUID());
  const fallbackAction = await actionFor(reader, fallback);
  assert.deepEqual(requests.at(-1), [permitted.text]);
  const fallbackRecall = {
    strategy: { id: "keyword", version: "1" },
    fallback: { from: { id: "unavailable-ranking", version: "2" } },
    selectedCount: 1,
  };
  assert.deepEqual((await reader.runContext(fallback.id)).memoryRecall, fallbackRecall);
  const beforeLookupFailure = requests.length;
  await app.close();
  ({ base, admin } = await open(brokenRetriever, true));
  reader = new HyperbotClient(base, credential);
  const unavailable = await reader.getRun(fallback.id);
  assert.deepEqual([unavailable.state, unavailable.error], ["interrupted", "memory_context_unavailable"]);
  await assert.rejects(reader.resolveAction(fallbackAction.id, { decision: "answer", text: "Continue" }), { status: 409 });
  assert.equal(requests.length, beforeLookupFailure);
  assert.deepEqual((await reader.runContext(fallback.id)).memoryRecall, fallbackRecall);
  const independent = await admin.createBot("Unaffected Bot", "Complete independent tasks.");
  const next = await admin.createRun(independent.id, "Continue the conversation", randomUUID());
  assert.equal((await admin.waitForRun(next.id, undefined, AbortSignal.timeout(9_000))).state, "succeeded");
  assert.equal((await admin.runContext(next.id)).memoryRecall, undefined);
});

test("active Bot memory search ranks old notes, scopes candidates before ranking and rechecks revisions", async t => {
  const { BotMemorySearch } = await import("../packages/execution/dist/memory-search.js");
  const db = new Store(":memory:");
  t.after(() => db.close());
  const bot = db.createBot("Writer", "Write briefs");
  const peer = db.createBot("Reviewer", "Review briefs");
  const scope = { botId: bot.id, runId: "run", userId: "owner", conversationId: "chat", groupId: null, appId: null };
  let team = false;
  const store = { ownsBot: (_, userId) => userId === "owner", isTeamDraft: () => team, toolScope: () => scope };
  let duringRanking;
  let candidates;
  const ranker = new KeywordMemories();
  const search = new BotMemorySearch(store, db, {
    async retrieveIds(query, rows) {
      candidates = rows;
      duringRanking?.();
      return ranker.retrieveIds(query, rows);
    },
  });
  async function lookup(query, limit) {
    candidates = [];
    const result = await search.execute(search.definitions(scope)[0], { query, limit }, { ...scope, signal: new AbortController().signal });
    return JSON.parse(result.content).matches;
  }
  const exact = db.addMemory(bot.id, "周报签名 QX-893", { tags: ["ＣＯＢＡＬＴ"] });
  for (let i = 0; i < 250; i++) db.addMemory(bot.id, `周报归档 ${i}`);
  const shared = db.addMemory(bot.id, "周报签名 PUBLIC", { visibility: "shared" });
  db.addMemory(bot.id, "An unrelated pin", { pinned: true });
  db.addMemory(peer.id, "周报签名 FOREIGN", { visibility: "shared" });
  assert((await lookup("周报签名")).some(hit => hit.id === exact.id));
  assert.equal(candidates.length, 128);
  assert(!candidates.some(entry => entry.botId === peer.id || entry.pinned));
  assert.deepEqual(await lookup("zyxwv"), []);
  assert.equal((await lookup("周报", 1)).length, 1);

  scope.groupId = "group";
  const expected = [{ id: shared.id, version: 1, text: shared.text }];
  assert.deepEqual(await lookup("周报签名"), expected);
  assert.deepEqual(candidates.map(entry => entry.id), [shared.id]);
  scope.groupId = null;
  scope.userId = "reader";
  assert.deepEqual(await lookup("周报签名"), expected);
  scope.userId = "owner";
  team = true;
  assert.deepEqual(await lookup("周报签名"), expected);
  team = false;

  scope.botId = peer.id;
  assert.deepEqual((await lookup("周报签名")).map(hit => hit.text), ["周报签名 FOREIGN"]);
  scope.botId = bot.id;
  scope.groupId = "group";
  duringRanking = () => db.updateMemory(bot.id, shared.id, { visibility: "private", expectedVersion: 1 });
  assert.deepEqual(await lookup("周报签名"), []);
  scope.groupId = null;
  duringRanking = () => db.deleteMemory(bot.id, exact.id);
  assert.deepEqual(await lookup("QX-893"), []);
  duringRanking = () => { throw new Error("backend unavailable"); };
  await assert.rejects(lookup("周报"), /backend unavailable/);
});

test("host executions without conversationId still mount Bot memory tools for the owner", async () => {
  const { MemoryTools } = await import("../packages/execution/dist/memory-tools.js");
  const { BotMemorySearch } = await import("../packages/execution/dist/memory-search.js");
  const db = new Store(":memory:");
  const bot = db.createBot("Host Memory Bot", "Remember host preferences.");
  const peer = db.createBot("Other Bot", "Separate notes.");
  db.addMemory(bot.id, "Prefer short SD answers", { tags: ["host"] });
  const ownsBot = (scope) => scope.userId === "owner";
  const tools = new MemoryTools(db, ownsBot);
  const base = {
    botId: bot.id, runId: "host-run", userId: "owner", appId: "sd-app", groupId: null,
    conversationId: null, triggerSource: null,
  };
  const hosted = {
    ...base,
    hostExecution: { externalId: "sd-session-1", contextRevision: "rev-1" },
  };
  assert.equal(tools.available("propose_bot_memory", hosted), true);
  assert.equal(tools.available("revise_bot_memory", hosted), true);
  assert.equal(tools.available("propose_bot_memory", { ...hosted, userId: "reader" }), false);
  assert.equal(tools.available("propose_bot_memory", { ...hosted, groupId: "g1" }), false);
  assert.equal(tools.available("propose_bot_memory", { ...hosted, triggerSource: "schedule" }), false);
  assert.equal(tools.available("propose_bot_memory", base), false);

  const store = {
    ownsBot: (botId, userId) => userId === "owner" && botId === bot.id,
    isTeamDraft: () => false,
    toolScope: (runId) => runId === "host-run" ? hosted : undefined,
  };
  const search = new BotMemorySearch(store, db, new KeywordMemories());
  const names = (scope) => search.definitions(scope).map(({ definition }) => definition.name);
  assert.deepEqual(names(hosted), ["search_bot_memory", "read_bot_memory"]);
  assert.deepEqual(names({ ...hosted, userId: "reader" }), ["search_bot_memory"]);
  assert.deepEqual(names({ ...hosted, groupId: "g1" }), ["search_bot_memory"]);
  assert.deepEqual(names({ ...hosted, triggerSource: "schedule" }), []);
  assert.deepEqual(names(base), []);

  const offer = search.definitions(hosted)[0];
  const result = await search.execute(offer, { query: "short SD", limit: 2 }, {
    ...hosted, signal: new AbortController().signal, callId: "call-1",
  });
  const matches = JSON.parse(result.content).matches;
  assert.equal(matches.length, 1);
  assert.match(matches[0].text, /Prefer short SD answers/);
  assert.equal(result.memoryReferences?.[0]?.id, matches[0].id);

  // Memories remain Bot-scoped; a peer Bot does not see them through the host path.
  const peerScope = { ...hosted, botId: peer.id, runId: "peer-host-run" };
  store.toolScope = (runId) => runId === "peer-host-run" ? peerScope : hosted;
  const peerOffer = search.definitions(peerScope)[0];
  const peerResult = await search.execute(peerOffer, { query: "short SD", limit: 2 }, {
    ...peerScope, signal: new AbortController().signal, callId: "call-2",
  });
  assert.deepEqual(JSON.parse(peerResult.content).matches, []);
});


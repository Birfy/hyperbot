import assert from "node:assert/strict";
import { modelReply } from "./support/openai.mjs";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { createApi } from "../packages/http/dist/api.js";
import { localAdmin } from "../packages/persistence/dist/access.js";
import { WorkerRuntime } from "../packages/agent-core/dist/index.js";
import { Store } from "../packages/persistence/dist/store.js";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { start } from "./support/process.mjs";

function groupRun(store, group, bot, input, handoff = null) {
  return store.postGroup(group.id, input, [bot.id], handoff?.id ?? null, randomUUID(), localAdmin).dispatch.runs[0];
}

test("a parked run keeps its conversation order, can be leased once and survives an expiry tick while leased", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const bot = store.createBot("First", "Read");
  const other = store.createBot("Other", "Write");
  const firstChat = store.createConversation(bot.id, localAdmin.userId);
  const parked = store.enqueue(bot.id, firstChat.id, "Choose", randomUUID()).run;
  const next = store.enqueue(bot.id, firstChat.id, "Continue", randomUUID()).run;
  const unrelated = store.enqueue(other.id, null, "Separate", randomUUID()).run;
  const initial = store.claim();
  assert.equal(initial.id, parked.id);
  const expiresAt = Date.now() + 20_000;
  store.startToolPause(parked.id, "fixture", [{ name: "ask_user", interruptId: "prompt", callId: "call", parameters: {},
    definition: { name: "ask_user", version: "1", description: "Ask", effect: "user_input", parameters: {} } }], expiresAt);
  store.releaseRunLease(initial);

  const separateClaim = store.claim();
  assert.equal(separateClaim.id, unrelated.id);
  assert.equal(store.claim(), undefined);
  store.finish(unrelated.id, "succeeded", "Other work completed.", null);
  store.releaseRunLease(separateClaim);

  const [action] = store.actions.pending(localAdmin.userId, Date.now(), () => true, parked.id);
  store.resolveAction(action, { decision: "answer", text: "Yes" });
  const resumed = store.claim();
  assert.equal(resumed.id, parked.id);
  assert.notEqual(resumed.leaseId, initial.leaseId);
  store.releaseRunLease(initial);
  assert.equal(store.claim(), undefined, "a stale lease cannot release a fresh claim");
  assert.deepEqual(store.expireToolPauses(expiresAt + 1), []);
  assert.equal(store.cancelRun(parked).run.state, "cancelled");
  assert.equal(store.claim(), undefined, "cancelled execution keeps the lane until its lease is released");
  store.releaseRunLease(resumed);
  const follower = store.claim();
  assert.equal(follower.id, next.id);
  store.finish(next.id, "succeeded", "Done", null);
  store.releaseRunLease(follower);
});

test("opposite handoffs in one group release both parent lanes for their queued children", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const a = store.createBot("Alpha", "Research");
  const b = store.createBot("Beta", "Write");
  const group = store.groups.create("Two-way work", localAdmin.userId);
  for (const bot of [a, b]) store.groups.addMember(group.id, "bot", bot.id);
  const first = groupRun(store, group, a, "A to B", b);
  const second = groupRun(store, group, b, "B to A", a);
  const parents = [store.claim(), store.claim()];
  assert.deepEqual(parents.map(({ id }) => id), [first.id, second.id]);
  for (const parent of parents) {
    store.finish(parent.id, "succeeded", "Stage output", null);
    store.releaseRunLease(parent);
  }
  const children = [store.claim(), store.claim()];
  assert.deepEqual(children.map(({ parentRunId, botId }) => [parentRunId, botId]), [[first.id, b.id], [second.id, a.id]]);
  for (const child of children) {
    store.finish(child.id, "succeeded", child.botId, null);
    store.releaseRunLease(child);
  }
  assert.equal(store.getRun(first.id).output, b.id);
  assert.equal(store.getRun(second.id).output, a.id);
  assert.equal(store.claim(), undefined);
});

async function waitFor(check, description) {
  const deadline = performance.now() + 7_000;
  while (performance.now() < deadline) {
    const value = check();
    if (value) return value;
    await sleep(25);
  }
  assert.fail(`Timed out waiting for ${description}`);
}

test("Agent Core models overlap across Bots at the configured limit and preserve same-chat FIFO", { timeout: 45_000 }, async (t) => {
  const requests = new Map();
  const gates = new Map(["parallel:Alpha", "parallel:Beta", "third:Gamma", "first private:Alpha"]
    .map((key) => [key, Promise.withResolvers()]));
  let inFlight = 0;
  let peak = 0;
  const model = createServer(async (request, response) => {
    const chunks = [];
    for await (const part of request) chunks.push(part);
    const body = JSON.parse(Buffer.concat(chunks));
    const { messages } = body;
    if (messages.some(({ content }) => typeof content === "string" && content.includes('"decision":"ignore|respond|intervene"'))) {
      modelReply(response, body, { role: "assistant", content: JSON.stringify({ decision: "respond", effort: "quick", reason: "fixture" }) },
        { id: "group-participation", model: "concurrent-fixture" });
      return;
    }
    const raw = messages.at(-1).content;
    const context = raw.startsWith("{") ? JSON.parse(raw) : { current_request: raw };
    const bot = messages.find(({ role }) => role === "system").content.match(/Agent (Alpha|Beta|Gamma) handles this input/)?.[1];
    const key = `${context.current_request}:${bot}`;
    const handle = { context, messages, closed: false, completed: false };
    const count = requests.get(key) ?? [];
    requests.set(key, [...count, handle]);
    inFlight++;
    peak = Math.max(peak, inFlight);
    response.once("close", () => {
      handle.closed = true;
      inFlight--;
      gates.get(key)?.resolve();
    });
    await gates.get(key)?.promise;
    if (response.destroyed) return;
    handle.completed = true;
    modelReply(response, body, { role: "assistant", content: `Done ${context.current_request} by ${bot}` }, {
      id: `chatcmpl-${bot}`, model: "concurrent-fixture", usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
    });
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    for (const gate of gates.values()) gate.resolve();
    await new Promise((resolve) => model.close(resolve));
  });
  const workerToken = "concurrency-worker-token-ci";
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0",
    HYPERBOT_MODEL: "concurrent-fixture", HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, HYPERBOT_MODEL_KEY: "local-fixture",
  }, "Hyperbot worker listening at ");
  const store = new Store(":memory:");
  const ownerToken = "concurrency-owner-token-fixture";
  const app = createApi({
    store, token: ownerToken, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories(),
    maxActiveRuns: 2, runtime: new WorkerRuntime(new URL(worker.address), workerToken),
  });
  t.after(() => app.close());
  const client = new HyperbotClient(await app.listen({ host: "127.0.0.1", port: 0 }), ownerToken);
  const [a, b, c] = await Promise.all(["Alpha", "Beta", "Gamma"].map((name) => client.createBot(name, `Agent ${name} handles this input.`)));
  const group = await client.createGroup("Parallel");
  await client.addGroupMember(group.id, "bot", a.id);
  await client.addGroupMember(group.id, "bot", b.id);
  await client.postGroupMessage(group.id, { input: "Public context" }, randomUUID());
  const both = await client.postGroupMessage(group.id, { input: "parallel", mentionedBotIds: [a.id, b.id] }, randomUUID());
  const alphaRun = both.runs.find(({ botId }) => botId === a.id);
  const betaRun = both.runs.find(({ botId }) => botId === b.id);
  const seenA = await waitFor(() => requests.get("parallel:Alpha")?.[0], "the first Alpha model call");
  const seenB = await waitFor(() => requests.get("parallel:Beta")?.[0], "Beta to reach the model before Alpha returns");
  assert.equal(peak, 2);
  for (const { messages } of [seenA, seenB]) {
    assert(messages.some(({ role, content }) => role === "user" && content.includes("Public context")));
  }
  assert.equal((await client.getRun(alphaRun.id)).state, "running");
  assert.equal((await client.getRun(betaRun.id)).state, "running");

  const follower = (await client.postGroupMessage(group.id, { input: "follow Alpha", mentionedBotIds: [a.id] }, randomUUID())).runs[0];
  const third = await client.createRun(c.id, "third", randomUUID());
  assert.equal((await client.getRun(follower.id)).state, "queued");
  assert.equal((await client.getRun(third.id)).state, "queued");
  gates.get("parallel:Beta").resolve();
  await waitFor(() => requests.get("third:Gamma")?.[0], "Gamma to take the released slot");
  assert.equal((await client.getRun(follower.id)).state, "queued");
  assert.equal((await client.cancelRun(alphaRun.id)).state, "cancelled");
  await waitFor(() => seenA.closed, "cancellation to close only Alpha's model request");
  assert.equal(seenA.completed, false);
  assert.equal((await client.getRun(third.id)).state, "running");
  const followCall = await waitFor(() => requests.get("follow Alpha:Alpha")?.[0], "Alpha's next group message to acquire its lane");
  assert(followCall.messages.some(({ role, content }) => role === "user" && content.includes("Public context") && content.includes("：parallel")));
  gates.get("third:Gamma").resolve();
  const done = (id) => client.waitForRun(id, undefined, AbortSignal.timeout(8_000));
  assert.equal((await done(follower.id)).state, "succeeded");
  assert.equal((await done(betaRun.id)).state, "succeeded");
  assert.equal((await done(third.id)).state, "succeeded");
  assert.deepEqual((await client.listGroupMessages(group.id)).filter(({ authorKind }) => authorKind === "bot")
    .map(({ runId }) => runId), [betaRun.id, follower.id]);

  const chat = await client.createConversation(a.id);
  const laterChat = await client.createConversation(a.id);
  const first = await client.sendMessage(chat.id, "first private", randomUUID());
  await waitFor(() => requests.get("first private:Alpha")?.[0], "the first private turn");
  const after = await client.sendMessage(chat.id, "second private", randomUUID());
  const isolated = await client.sendMessage(laterChat.id, "separate private", randomUUID());
  assert.equal((await done(isolated.id)).state, "succeeded");
  assert.equal((await client.getRun(after.id)).state, "queued");
  gates.get("first private:Alpha").resolve();
  assert.equal((await done(first.id)).state, "succeeded");
  assert.equal((await done(after.id)).state, "succeeded", worker.diagnostics());
  assert.deepEqual(requests.get("second private:Alpha")[0].context.prior_turns,
    [{ input: "first private", output: "Done first private by Alpha" }]);
  assert.equal(requests.get("separate private:Alpha")[0].context.prior_turns, undefined);
  assert(requests.values().every((items) => items.length === 1), "no execution should be claimed or sent twice");
  assert.equal(peak, 2);
});

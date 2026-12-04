import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../packages/persistence/dist/store.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { modelReply, startModelStream } from "./support/openai.mjs";
import { start, stop } from "./support/process.mjs";
import { usageProfile } from "./support/usage.mjs";

test("model caps reserve calls across concurrent runs and retain scoped usage after a restart", { timeout: 40_000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-caps-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const database = join(folder, "usage.sqlite");
  const store = new Store(database);
  let limited, responseBudget, memoryBot, measuredMemoryBot, attemptBot, historic;
  try {
    limited = store.createBot("Call cap", "Answer briefly.");
    responseBudget = store.createBot("Token cap", "Answer briefly.");
    memoryBot = store.createBot("Memory cap", "Answer briefly.");
    store.setMemoryCapture(memoryBot.id, true);
    measuredMemoryBot = store.createBot("Measured memory", "Answer briefly.");
    store.setMemoryCapture(measuredMemoryBot.id, true);
    attemptBot = store.createBot("Attempt cap", "Ask a question before answering.", undefined, null, ["ask_user"]);
    historic = store.enqueue(limited.id, null, "Earlier run", randomUUID()).run;
    const execution = store.claim();
    store.finish(historic.id, "succeeded", "Earlier reply", null);
    store.releaseRunLease(execution);
  } finally { store.close(); }
  const legacy = new DatabaseSync(database);
  try {
    legacy.exec(`DROP TRIGGER execution_event_model_call; DROP TRIGGER execution_event_model_usage;
      DROP INDEX agent_model_calls_started_at; DROP INDEX agent_model_calls_attempt;
      ALTER TABLE agent_model_calls DROP COLUMN attempt; ALTER TABLE agent_model_calls DROP COLUMN purpose;
      ALTER TABLE agent_model_calls DROP COLUMN model_id; ALTER TABLE agent_model_calls DROP COLUMN started_at;
      ALTER TABLE agent_model_calls DROP COLUMN denied; PRAGMA user_version = 58;`);
    legacy.prepare("INSERT INTO agent_model_calls VALUES (?, ?, ?, ?)")
      .run(historic.id, randomUUID(), "historical-call", JSON.stringify({ status: "known", input_tokens: 9, output_tokens: 3 }));
  } finally { legacy.close(); }
  const profile = await usageProfile(folder, { bots: {
    [limited.id]: [{ period: "day", calls: 1 }],
    [responseBudget.id]: [{ period: "month", tokens: 1 }],
    [memoryBot.id]: [{ period: "day", calls: 0, automatedOnly: true }],
    [attemptBot.id]: [{ period: "attempt", calls: 1 }],
  } });
  const messages = [];
  const upstream = createServer(async (request, response) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    messages.push(body.messages);
    const fixture = { id: randomUUID(), model: "usage-fixture" };
    const usage = { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 };
    const limitPause = body.messages.some(({ content }) => content === "Pause before the attempt cap");
    if (body.stream) {
      const stream = startModelStream(response, fixture);
      if (limitPause) {
        stream.write({ tool_calls: [{ index: 0, id: "ask-before-cap", type: "function",
          function: { name: "ask_user", arguments: JSON.stringify({ question: "Continue?" }) } }] });
      } else stream.write({ content: "Done." });
      stream.finish(limitPause ? "tool_calls" : "stop", usage);
    } else {
      const content = JSON.stringify(body.messages).includes("[HX-1]")
        ? JSON.stringify({ user_profile: ["Use the title Pine for setup instructions. [HX-1]"] }) : "Done.";
      modelReply(response, body, { role: "assistant", content }, { ...fixture, usage });
    }
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const token = "hyperbot-model-usage-owner-fixture";
  const workerToken = "hyperbot-model-usage-worker-fixture";
  async function launch() {
    const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
      HYPERBOT_MODEL: "usage-fixture", HYPERBOT_MODEL_KEY: "fixture", HYPERBOT_MODEL_URL: `http://127.0.0.1:${upstream.address().port}/v1`,
      HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0",
    }, "Hyperbot worker listening at ");
    const server = await start(t, process.execPath, "apps/server/dist/main.js", {
      HYPERBOT_API_TOKEN: token, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: worker.address,
      HYPERBOT_PORT: "0", HYPERBOT_DB: database, HYPERBOT_PROFILE: profile, HYPERBOT_MAX_ACTIVE_RUNS: "4",
    }, "Hyperbot API listening at ");
    return { worker, server, client: new HyperbotClient(server.address, token) };
  }
  let { worker, server, client } = await launch();
  const complete = (run) => client.waitForRun(run.id, undefined, AbortSignal.timeout(9_000));
  const submit = (bot, text) => client.createRun(bot.id, text, randomUUID());
  assert((await client.capabilities()).features.includes("model-usage"));
  const historicalUsage = (await client.runUsage(historic.id)).totals;
  assert.deepEqual([historicalUsage.measuredCalls, historicalUsage.inputTokens, historicalUsage.outputTokens], [1, 9, 3]);
  assert.equal((await client.usage()).totals.calls, 0);
  const pair = await Promise.all(["First concurrent call", "Second concurrent call"].map((input) => submit(limited, input)));
  const completed = await Promise.all(pair.map(complete));
  const accepted = completed.find(({ state }) => state === "succeeded");
  assert(accepted, worker.diagnostics());
  assert.equal(completed.filter(({ error }) => error === "model_budget_exceeded").length, 1);
  assert.equal(messages.length, 1);
  const calls = await client.usage({ botId: limited.id, groupBy: "model" });
  assert.equal(calls.totals.calls, 1);
  assert.equal(calls.totals.deniedCalls, 1);
  assert.equal(calls.buckets[0].key, "usage-fixture");
  assert.equal((await client.runUsage(accepted.id, 0)).totals.measuredCalls, 1);
  assert(calls.totals.inputTokens > 0 && calls.totals.outputTokens > 0);
  const trace = await Array.fromAsync(client.executionEvents(accepted.id));
  const usageEvent = trace.find(({ type, usage }) => type === "model.usage_reported" && usage.status === "known");
  assert(usageEvent);
  assert(trace.some(({ type, callId }) => type === "model.call_started" && callId === usageEvent.callId));
  assert.deepEqual(usageEvent.usage, { status: "known", inputTokens: calls.totals.inputTokens, outputTokens: calls.totals.outputTokens });

  const memorySource = await client.createConversation(memoryBot.id);
  const note = await client.sendMessage(memorySource.id, "I always prefer the title Forest for my setup instructions.", randomUUID());
  assert.equal((await complete(note)).state, "succeeded");
  const deadline = AbortSignal.timeout(7_000);
  let receipt;
  while (!(receipt = (await client.runUsage(note.id)).buckets.find(({ key }) => key === "memory_capture")?.deniedCalls)) {
    await sleep(40, undefined, { signal: deadline });
  }
  assert.equal(receipt, 1);
  assert.equal((await client.listMemories(memoryBot.id)).length, 0);
  assert.equal(messages.length, 2, "a capped memory helper must not reach the provider");

  assert.equal((await complete(await submit(responseBudget, "Give one measured response"))).state, "succeeded");
  const blocked = await complete(await submit(responseBudget, "This input is beyond the reported token cap"));
  assert.equal(blocked.error, "model_budget_exceeded");
  assert((await Array.fromAsync(client.executionEvents(blocked.id))).some(({ type }) => type === "model.call_denied"));
  assert.equal(messages.length, 3);

  const measuredChat = await client.createConversation(measuredMemoryBot.id);
  const measuredNote = await client.sendMessage(measuredChat.id, "I always prefer the title Pine for my setup instructions.", randomUUID());
  assert.equal((await complete(measuredNote)).state, "succeeded");
  const captured = AbortSignal.timeout(7_000);
  while (!(await client.listMemories(measuredMemoryBot.id)).length) await sleep(40, undefined, { signal: captured });
  const memoryTotals = (await client.runUsage(measuredNote.id)).buckets.find(({ key }) => key === "memory_capture");
  assert.deepEqual([memoryTotals.measuredCalls, memoryTotals.inputTokens, memoryTotals.outputTokens], [1, 4, 2]);
  assert.equal(messages.length, 5);

  const user = await client.createUser("Another owner");
  const app = await client.createApplication("Usage fixture app", ["bots"]);
  const foreign = new HyperbotClient(server.address, await client.issueAppCredential(app.id, user.id));
  assert.equal((await foreign.usage()).totals.calls, 0);
  await assert.rejects(foreign.runUsage(accepted.id), { status: 404 });
  await assert.rejects(client.usage({ from: "2026-02-31", to: "2026-03-04" }), { status: 400, code: "invalid_usage_query" });
  await assert.rejects(client.runUsage(accepted.id, -1), { status: 400, code: "invalid_run_attempt" });

  await stop(server.child);
  await stop(worker.child);
  ({ worker, server, client } = await launch());
  const again = await complete(await submit(limited, "The day cap survives restart"));
  assert.equal(again.error, "model_budget_exceeded");
  assert.equal(messages.length, 5);
  const summary = await client.usage({ botId: limited.id, groupBy: "purpose" });
  assert.equal(summary.totals.calls, 1);
  assert.equal(summary.totals.deniedCalls, 2);
  assert.equal(summary.buckets[0].key, "agent");

  const parked = await submit(attemptBot, "Pause before the attempt cap");
  let action;
  const parkedDeadline = AbortSignal.timeout(7_000);
  while (!(action = (await client.listActions(parked.id))[0])) await sleep(40, undefined, { signal: parkedDeadline });
  await client.resolveAction(action.id, { decision: "answer", text: "Continue." });
  assert.equal((await complete(parked)).error, "model_budget_exceeded");
  const attempt = (await client.runUsage(parked.id, 0)).totals;
  assert.deepEqual([attempt.calls, attempt.deniedCalls], [1, 1]);
  assert.equal(messages.length, 6);

});

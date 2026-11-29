import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createApi } from "../packages/http/dist/api.js";
import { Sqlite } from "../packages/persistence/dist/database.js";
import { WorkerRuntime } from "../packages/agent-core/dist/index.js";
import { localAdmin } from "../packages/persistence/dist/access.js";
import { Store } from "../packages/persistence/dist/store.js";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { start, stop } from "./support/process.mjs";

test("run diagnostics correlate webhook, retry and delivery without logging user or provider data", async (t) => {
  const token = "diagnostics-token-local-secret";
  const note = "private-message-content-never-log";
  const providerError = "raw-provider-response-never-log";
  const eventId = "external-event-reference-never-log";
  const records = [];
  const logger = { level: "info", stream: { write(line) { records.push(JSON.parse(line)); } } };
  const store = new Store(":memory:", undefined, {
    id: "diagnostics-publisher", version: "1",
    publish({ delivery }, commit) {
      const messageId = commit();
      if (delivery.attempts === 0) throw new Error(providerError);
      return messageId;
    },
  });
  let attempts = 0;
  const app = createApi({ store, token, logger, compressor: new RecentTurns(), memories: store, retriever: new KeywordMemories(),
    runtime: { async execute({ runId, input }) {
      assert(input.includes(note));
      if (++attempts === 1) throw new Error(providerError);
      return { protocol: 1, runId, output: note };
    } },
  });
  app.get("/fixture/failure/:secret", async () => { throw new Error(providerError); });
  t.after(() => app.close());
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const client = new HyperbotClient(origin, token);
  const bot = await client.createBot("Reporter", "Handle webhook");
  const group = await client.createGroup("Delivery");
  await client.addGroupMember(group.id, "bot", bot.id);
  const { rule, secret } = await client.createWebhook({
    name: note, botId: bot.id, groupId: group.id, instruction: "Generate a reply", payloadFields: ["secret"],
  });
  const body = JSON.stringify({ secret: note });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", secret).update(`${timestamp}\n${eventId}\n`).update(body).digest("hex");
  const response = await fetch(new URL(`/v1/hooks/${rule.id}`, origin), { method: "POST", body, headers: {
    "content-type": "application/json", "x-hyperbot-event-id": eventId, "x-hyperbot-timestamp": timestamp,
    "x-hyperbot-signature": `v1=${signature}`,
  } });
  assert.equal(response.status, 202);
  const { runId } = await response.json();
  const first = await client.waitForRun(runId, undefined, AbortSignal.timeout(5_000));
  assert.equal(first.state, "failed");
  assert.equal((await client.runSummary(runId)).failureStage, "execution");
  assert.equal((await client.webhookHistory(rule.id))[0].failureStage, "execution");
  assert.equal((await Array.fromAsync(client.events(runId))).at(-1).failureStage, "execution");
  await client.retryAutomation(runId, randomUUID());
  assert.equal((await client.waitForRun(runId, undefined, AbortSignal.timeout(5_000))).state, "succeeded");
  const [pending] = await client.listResultDeliveries(runId);
  assert.equal(pending.status, "pending");
  assert.equal((await client.listGroupMessages(group.id)).filter(({ runId: id }) => id === runId).length, 0);
  const delivered = await client.retryResultDelivery(runId, pending.id);
  assert.equal(delivered.status, "published");
  const routeFailure = await fetch(new URL(`/fixture/failure/${note}?token=${token}`, origin), { headers: {
    authorization: `Bearer ${token}`,
  } });
  assert.equal(routeFailure.status, 500);
  assert.deepEqual(await routeFailure.json(), { error: "internal_error" });

  const states = records.filter(({ event, runId: id }) => event === "run.state_changed" && id === runId);
  assert.deepEqual(states.map(({ state, attempt }) => [state, attempt]), [
    ["queued", 0], ["running", 0], ["failed", 0], ["queued", 1], ["running", 1], ["succeeded", 1],
  ]);
  const triggerEventHash = createHash("sha256").update(eventId).digest("hex");
  assert(states.every((entry) => entry.triggerId === rule.id && entry.triggerEventHash === triggerEventHash
    && entry.triggerSource === "webhook" && entry.conversationId === group.id && entry.botId === bot.id));
  assert(states.slice(1).every(({ elapsedMs }) => Number.isFinite(elapsedMs) && elapsedMs >= 0));
  assert.equal(states[2].failureStage, "execution");
  assert.match(states[1].executionId, /^[0-9a-f-]{36}$/);
  assert.equal(states[2].executionId, states[1].executionId);
  assert.equal(states[3].executionId, null);
  assert.notEqual(states[4].executionId, states[1].executionId);
  const deliveries = records.filter(({ event }) => event === "run.delivery");
  assert.deepEqual(deliveries.map(({ runId, status, deliveryId, deliveryAttempt, messageId }) =>
    [runId, status, deliveryId, deliveryAttempt, messageId]), [
    [runId, "pending", pending.id, 1, null], [runId, "published", pending.id, 2, delivered.messageId],
  ]);
  assert(deliveries.every(({ executionId }) => executionId === states[4].executionId));
  assert(records.some(({ event, route }) => event === "http.error" && route === "/fixture/failure/:secret"));
  const json = JSON.stringify(records);
  for (const privateValue of [note, secret, token, providerError, signature, eventId]) assert(!json.includes(privateValue));
});

test("context failure reports its stage without invoking Agent Core", async (t) => {
  const token = "context-diagnostics-token-test";
  const store = new Store(":memory:");
  let executed = false;
  const api = createApi({
    store, token, logger: false, memories: store, compressor: new RecentTurns(),
    retriever: new KeywordMemories(),
    runtime: { async execute() { executed = true; throw new Error("unexpected execution"); } },
  });
  t.after(() => api.close());
  const origin = await api.listen({ port: 0, host: "127.0.0.1" });
  const client = new HyperbotClient(origin, token);
  const bot = await client.createBot("Context bot", "Use notes");
  await client.addMemory(bot.id, "An existing note");
  t.mock.method(store, "recallCandidates", () => { throw new Error("Memory storage is unavailable"); });
  const run = await client.createRun(bot.id, "Invoke the context adapter", randomUUID());
  await client.waitForRun(run.id, undefined, AbortSignal.timeout(5_000));
  assert.equal((await client.runSummary(run.id)).failureStage, "context");
  assert.equal((await Array.fromAsync(client.events(run.id))).at(-1).failureStage, "context");
  assert.equal(executed, false);
});

test("real Worker reports provider failure with the run ID and never writes prompt or provider logs", { timeout: 25_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-private-logs-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const prompt = "private-model-prompt-fixture";
  const provider = "sensitive-provider-error-fixture";
  let receivedPrompt = false;
  const model = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    receivedPrompt ||= Buffer.concat(chunks).includes(prompt);
    response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
      error: { type: "invalid_request_error", message: provider },
    }));
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => model.close(resolve)));

  const interpreter = process.env.HYPERBOT_TEST_PYTHON || ".venv/bin/python";
  const workerToken = "safe-worker-diagnostics-token";
  const worker = await start(t, interpreter.includes("/") ? resolve(interpreter) : interpreter, resolve("packages/agent-core/worker/worker.py"), {
    HYPERBOT_WORKER_PORT: "0", HYPERBOT_WORKER_TOKEN: workerToken,
    HYPERBOT_MODEL: "diagnostics-fixture", HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`,
    HYPERBOT_MODEL_KEY: "worker-diagnostics-test-key",
  }, "Hyperbot worker listening at ", { cwd: directory });
  const token = "safe-api-diagnostics-token";
  const store = new Store(":memory:");
  const records = [];
  const api = createApi({ store, token, persistentAgent: true, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories(),
    runtime: new WorkerRuntime(new URL(worker.address), workerToken),
    logger: { level: "info", stream: { write(line) { records.push(JSON.parse(line)); } } },
  });
  t.after(() => api.close());
  const address = await api.listen({ host: "127.0.0.1", port: 0 });
  const client = new HyperbotClient(address, token);
  const bot = await client.createBot("Worker log test", "Respond to the test");
  const chat = await client.createConversation(bot.id);
  const run = await client.sendMessage(chat.id, prompt, randomUUID());
  assert.equal((await client.waitForRun(run.id, undefined, AbortSignal.timeout(12_000))).error, "execution_failed");
  assert(receivedPrompt);
  await stop(worker.child);
  const workerOutput = worker.diagnostics();
  assert.match(workerOutput, new RegExp(`"runId": "${run.id}"`));
  assert(!workerOutput.includes(prompt) && !workerOutput.includes(provider));
  assert.deepEqual(await readdir(directory, { recursive: true }).then((paths) => paths.filter((path) => path.endsWith(".log"))), []);
  const failed = records.find(({ event, state, runId }) => event === "run.state_changed" && state === "failed" && runId === run.id);
  assert(failed?.agentSessionId && failed.agentSessionId !== run.id);
  assert.equal(failed.conversationId, chat.id);
  const workerFailure = workerOutput.split("\n").find((line) => line.includes('"worker.execution_failed"'));
  assert(workerFailure);
  const workerTrace = JSON.parse(workerFailure.slice(workerFailure.indexOf("{")));
  assert.match(failed.executionId, /^[0-9a-f-]{36}$/);
  assert.match(failed.workerId, /^[0-9a-f]{32}$/);
  assert.deepEqual([workerTrace.runId, workerTrace.executionId, workerTrace.workerId],
    [failed.runId, failed.executionId, failed.workerId]);
  assert(!JSON.stringify(records).includes(provider));
});

test("upgrading a live v37 lease retains its execution identity when startup interrupts the run", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-execution-diagnostics-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "hyperbot.sqlite");
  let store = new Store(path);
  t.after(() => store.close());
  const bot = store.createBot("Debug", "Explain execution state.");
  const { run } = store.enqueue(bot.id, null, "Before migration", "migration", localAdmin);
  const workerId = "a".repeat(32);
  const lease = store.claim(workerId);
  assert.equal(lease.id, run.id);
  store.close();
  const old = new Sqlite(path);
  try { old.exec("DROP TABLE run_attempt_executions; DROP TABLE undispatched_run_leases; PRAGMA user_version = 37"); }
  finally { old.close(); }

  store = new Store(path);
  const records = [];
  store.observeRuns((record) => records.push(record));
  store.interruptStaleRuns();
  store.recordRunDiagnostic(run.id, { event: "run.issue", code: "host_restarted" });
  assert.deepEqual(records.map(({ state, executionId, workerId: worker }) => [state, executionId, worker]), [
    ["interrupted", lease.leaseId, workerId], [undefined, lease.leaseId, workerId],
  ]);
  assert.equal(store.getRun(run.id).error, "host_restarted");

  const { run: resumed } = store.enqueue(bot.id, null, "Wait between steps", "continuation", localAdmin);
  const initial = store.claim(workerId);
  assert.equal(initial.id, resumed.id);
  const name = "ask_user";
  store.startToolPause(resumed.id, "waiting-for-answer", [{
    interruptId: "ask", callId: "ask", name, parameters: { question: "Continue?" },
    definition: { name, version: "1", description: "Ask a question", effect: "user_input", parameters: {} },
  }], Date.now() + 10_000);
  store.releaseRunLease(initial);
  const [question] = store.tools.calls(store.tools.pause(resumed.id));
  store.resolveAction(store.actions.get(question.id), { decision: "answer", text: "Continue" });
  const replacement = "b".repeat(32);
  const latest = store.claim(replacement);
  assert.equal(latest.id, resumed.id);
  assert.equal(latest.attempt, initial.attempt);
  store.finish(resumed.id, "succeeded", "Done", null, { releaseLeaseId: latest.leaseId });
  const trace = records.at(-1);
  assert.deepEqual([trace.state, trace.executionId, trace.workerId], ["succeeded", latest.leaseId, replacement]);
});

test("commit observers never report rolled-back operations", () => {
  const db = new Sqlite(":memory:");
  const observations = [];
  try {
    db.exec("CREATE TABLE receipts (id INTEGER PRIMARY KEY)");
    assert.throws(() => db.transaction(() => {
      db.exec("INSERT INTO receipts VALUES (1)");
      db.afterCommit(() => observations.push("rolled back"));
      throw new Error("rollback");
    }), /rollback/);
    db.transaction(() => {
      db.exec("INSERT INTO receipts VALUES (2)");
      db.afterCommit(() => observations.push(db.get("SELECT id FROM receipts").id));
      assert.deepEqual(observations, []);
    });
    assert.deepEqual(observations, [2]);
  } finally { db.close(); }
});

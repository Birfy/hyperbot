import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { createApi } from "../apps/server/dist/api.js";
import { WorkerRuntime } from "../apps/server/dist/runtime.js";
import { Store } from "../apps/server/dist/store.js";
import { ToolRegistry } from "../apps/server/dist/tools.js";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { start } from "./support/process.mjs";

const workerToken = "recovery-worker-token-for-ci";
const ownerToken = "recovery-owner-token-for-ci";
const python = process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python";

async function fixtureModel(t, paused = [], approvals = [], reply = "Completed") {
  const requests = [];
  const outstanding = new Set();
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks));
    const user = messages.find(({ role }) => role === "user")?.content;
    const input = typeof user === "string" && user.startsWith("{") ? JSON.parse(user).current_request : user;
    const head = { input, state: "received" };
    requests.push(head);
    outstanding.add(response);
    response.once("close", () => {
      outstanding.delete(response);
      if (head.state !== "replied") head.state = "disconnected";
    });
    if (paused.includes(input)) return;
    let message = { role: "assistant", content: reply };
    if (approvals.includes(input) && !messages.some(({ role }) => role === "tool")) {
      message = { role: "assistant", content: null, tool_calls: [{
        id: "action_write", type: "function", function: { name: "record_approved_write", arguments: "{}" },
      }] };
    }
    head.state = "replied";
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      id: `chatcmpl-${requests.length}`, object: "chat.completion", created: 1, model: "recovery-fixture",
      choices: [{ index: 0, message, finish_reason: message.tool_calls ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    for (const response of outstanding) response.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  return {
    requests, url: `http://127.0.0.1:${server.address().port}/v1`,
    async waitFor(input) { return waitUntil(() => requests.find((item) => item.input === input), `model request ${input}`); },
  };
}

function startWorker(t, model, port = "0") {
  return start(t, python, "workers/agent/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: port,
    HYPERBOT_MODEL: "recovery-fixture", HYPERBOT_MODEL_URL: model.url, HYPERBOT_MODEL_KEY: "local-test-key",
  }, "Hyperbot worker listening at ");
}

async function waitUntil(check, description, milliseconds = 8_000) {
  const end = performance.now() + milliseconds;
  while (performance.now() < end) {
    const value = await check();
    if (value) return value;
    await sleep(35);
  }
  assert.fail(`Timed out waiting for ${description}`);
}

async function workbench(t, runtime, tools, store = new Store(":memory:")) {
  const app = createApi({ store, runtime, token: ownerToken, memories: store, compressor: new RecentTurns(),
    retriever: new KeywordMemories(), maxActiveRuns: 1, ...(tools ? { tools } : {}) });
  t.after(() => app.close());
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  return new HyperbotClient(origin, ownerToken);
}

function done(client, id) {
  return client.waitForRun(id, undefined, AbortSignal.timeout(15_000));
}

test("Worker crash retains unstarted work and invalidates previous approvals before tools can execute", { timeout: 55_000 }, async (t) => {
  const model = await fixtureModel(t, ["In-flight run"], ["Old approval", "Unanswered", "Missing continuation", "Fresh approval"]);
  const worker = await startWorker(t, model);
  const runtime = new WorkerRuntime(new URL(worker.address), workerToken);
  const initialWorker = await runtime.workerId();
  assert.match(initialWorker, /^[a-f0-9]{32}$/);
  assert.equal((await fetch(new URL("/internal/v1/health", worker.address))).status, 401);
  let writes = 0;
  const tools = new ToolRegistry([{
    definitions: () => [{ name: "record_approved_write", version: "1", description: "Record one approved write.",
      effect: "write", parameters: { type: "object", additionalProperties: false } }],
    async execute() { writes++; return { content: "Write recorded." }; },
  }]);
  const store = new Store(":memory:");
  const client = await workbench(t, runtime, tools, store);
  const bot = await client.createBot("Reporter", "Follow the task.");
  await client.setBotTool(bot.id, "record_approved_write", true);
  const submit = (input) => client.createRun(bot.id, input, randomUUID());
  const action = (id) => waitUntil(async () => (await client.listActions(id))[0], `approval for ${id}`);
  const old = await submit("Old approval");
  const oldAction = await action(old.id);
  const unanswered = await submit("Unanswered");
  const unansweredAction = await action(unanswered.id);
  const running = await submit("In-flight run");
  const upstream = await model.waitFor("In-flight run");
  const queued = await submit("Pending start");
  assert.equal((await client.getRun(queued.id)).state, "queued");
  assert.deepEqual(await client.health(), {
    status: "ready", queue: { active: 1, limit: 1, queued: 1, waitingUser: 2, waitingChild: 0 },
  });

  const exit = once(worker.child, "exit");
  worker.child.kill("SIGKILL");
  await exit;
  const interrupted = await done(client, running.id);
  assert.equal(interrupted.state, "interrupted");
  assert.equal(interrupted.error, "worker_disconnected");
  await waitUntil(() => upstream.state === "disconnected", "the accepted model call to close");
  await client.resolveAction(oldAction.id, { decision: "approve" });
  await waitUntil(async () => (await client.health()).status === "worker_unavailable", "health to report the outage");
  assert.equal((await client.getRun(queued.id)).state, "queued");
  assert.equal((await client.getRun(unanswered.id)).state, "waiting_user");
  assert.equal(writes, 0);
  assert.equal(model.requests.filter(({ input }) => input === "Pending start").length, 0);

  const restarted = await startWorker(t, model, new URL(worker.address).port);
  assert.equal(restarted.address, worker.address);
  assert.notEqual(await runtime.workerId(), initialWorker);
  const stale = await fetch(new URL("/internal/v1/execute", restarted.address), {
    method: "POST",
    headers: { authorization: `Bearer ${workerToken}`, "x-hyperbot-worker-id": initialWorker },
    body: "{}",
  });
  assert.equal(stale.status, 503);
  assert.deepEqual(await stale.json(), { error: "worker_instance_changed" });
  for (const run of [old, unanswered]) {
    const result = await done(client, run.id);
    assert.equal(result.state, "interrupted");
    assert.equal(result.error, "continuation_unavailable");
    assert.deepEqual(await client.listActions(run.id), []);
  }
  await assert.rejects(client.resolveAction(unansweredAction.id, { decision: "approve" }), { status: 409 });
  assert.deepEqual(await done(client, queued.id), { ...queued, state: "succeeded", output: "Completed" });
  assert.equal(writes, 0);
  assert.equal(model.requests.filter(({ input }) => input === "In-flight run").length, 1);
  assert.equal(model.requests.filter(({ input }) => input === "Pending start").length, 1);
  assert.deepEqual((await Array.fromAsync(client.events(queued.id))).map(({ state }) => state), ["queued", "running", "succeeded"]);

  const abandoned = await submit("Missing continuation");
  const abandonedAction = await action(abandoned.id);
  const pause = store.tools.pause(abandoned.id);
  const discard = await fetch(new URL("/internal/v1/discard", restarted.address), {
    method: "POST",
    headers: { authorization: `Bearer ${workerToken}`, "x-hyperbot-worker-id": pause.workerId },
    body: JSON.stringify({ protocol: 1, runId: abandoned.id, continuation: pause.continuation }),
  });
  assert.equal(discard.status, 200);
  await discard.body.cancel();
  await client.resolveAction(abandonedAction.id, { decision: "approve" });
  assert.equal((await done(client, abandoned.id)).error, "continuation_unavailable");
  assert.equal(writes, 0);

  const fresh = await submit("Fresh approval");
  await client.resolveAction((await action(fresh.id)).id, { decision: "approve" });
  assert.equal((await done(client, fresh.id)).state, "succeeded");
  assert.equal(writes, 1);
});

test("accepted Worker execution is cached by ID and the same ID cannot execute a different payload", { timeout: 35_000 }, async (t) => {
  const model = await fixtureModel(t);
  const worker = await startWorker(t, model);
  const origin = new URL(worker.address);
  const instance = await new WorkerRuntime(origin, workerToken).workerId();
  const executionId = randomUUID();
  const runId = randomUUID();
  const base = { protocol: 1, runId, bot: { id: "bot", name: "Bot", instructions: "Respond." }, history: [], memories: [] };
  const invoke = (input) => fetch(new URL("/internal/v1/execute", origin), {
    method: "POST", headers: { authorization: `Bearer ${workerToken}`, "x-hyperbot-worker-id": instance,
      "x-hyperbot-execution-id": executionId, "content-type": "application/json" }, body: JSON.stringify({ ...base, input }),
  });
  const replies = await Promise.all([invoke("Execute once"), invoke("Execute once")]);
  for (const response of replies) {
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { protocol: 1, runId, output: "Completed" });
  }
  const repeated = await invoke("Execute once");
  assert.equal(repeated.status, 200);
  await repeated.body.cancel();
  const conflict = await invoke("Separate work");
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { error: "execution_id_conflict" });
  assert.deepEqual(model.requests.map(({ input }) => input), ["Execute once"]);
});

test("caller timeout interrupts an accepted model call and continues with the next queued run", { timeout: 35_000 }, async (t) => {
  const model = await fixtureModel(t, ["Slow execution"]);
  const worker = await startWorker(t, model);
  const client = await workbench(t, new WorkerRuntime(new URL(worker.address), workerToken, 900));
  const bot = await client.createBot("Timeout fixture", "Answer accurately.");
  const warmup = await client.createRun(bot.id, "Ready", randomUUID());
  assert.equal((await done(client, warmup.id)).state, "succeeded");
  const slow = await client.createRun(bot.id, "Slow execution", randomUUID());
  const upstream = await model.waitFor("Slow execution");
  const queued = await client.createRun(bot.id, "After timeout", randomUUID());
  const stopped = await done(client, slow.id);
  assert.equal(stopped.state, "interrupted");
  assert.equal(stopped.error, "worker_timeout");
  await waitUntil(() => upstream.state === "disconnected", "the model request to be cancelled");
  assert.equal((await done(client, queued.id)).state, "succeeded");
  assert.equal(model.requests.filter(({ input }) => input === "Slow execution").length, 1);
});

test("a Worker replacement between readiness and acceptance releases the lease and retries unstarted work", { timeout: 25_000 }, async (t) => {
  const first = "a".repeat(32);
  const next = "b".repeat(32);
  const attempts = [];
  let instance = first;
  const server = createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/internal/v1/health") {
      response.end(JSON.stringify({ protocol: 1, workerId: instance }));
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { runId } = JSON.parse(Buffer.concat(chunks));
    attempts.push({ runId, executionId: request.headers["x-hyperbot-execution-id"],
      workerId: request.headers["x-hyperbot-worker-id"] });
    instance = next;
    if (request.headers["x-hyperbot-worker-id"] !== instance) {
      response.writeHead(503).end(JSON.stringify({ error: "worker_instance_changed" }));
    } else response.end(JSON.stringify({ protocol: 1, runId, output: "Accepted once" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const client = await workbench(t, new WorkerRuntime(new URL(`http://127.0.0.1:${server.address().port}`), workerToken));
  const bot = await client.createBot("Bot", "Answer.");
  const job = await client.createRun(bot.id, "Retry before acceptance", randomUUID());
  assert.equal((await done(client, job.id)).output, "Accepted once");
  assert.deepEqual(attempts.map(({ runId, workerId }) => [runId, workerId]), [[job.id, first], [job.id, next]]);
  assert.notEqual(attempts[0].executionId, attempts[1].executionId);
  assert.deepEqual((await Array.fromAsync(client.events(job.id))).map(({ state }) => state),
    ["queued", "running", "queued", "running", "succeeded"]);
});

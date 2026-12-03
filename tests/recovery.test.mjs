import assert from "node:assert/strict";
import { modelReply, startModelStream } from "./support/openai.mjs";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { writeProfile } from "./support/profiles.mjs";
import { createApi } from "../packages/http/dist/api.js";
import { WorkerRuntime, ContinuationUnavailable as WorkerContinuationUnavailable,
  WorkerInterrupted as AgentWorkerInterrupted, WorkerUnavailable as AgentWorkerUnavailable } from "../packages/agent-core/dist/index.js";
import { Store } from "../packages/persistence/dist/store.js";
import { ToolRegistry } from "../packages/execution/dist/tools.js";
import { ContinuationUnavailable, KeywordMemories, RecentTurns, WorkerInterrupted, WorkerUnavailable } from "../packages/core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { start } from "./support/process.mjs";

const workerToken = "recovery-worker-token-for-ci";
const ownerToken = "recovery-owner-token-for-ci";
const python = process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python";

async function fixtureModel(t, { paused = [], approvals = [], preview } = {}) {
  const requests = [];
  const outstanding = new Set();
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const { messages } = body;
    const user = messages.findLast(({ role }) => role === "user")?.content;
    const input = typeof user === "string" && user.startsWith("{") ? JSON.parse(user).current_request : user;
    const head = { input, state: "received" };
    requests.push(head);
    outstanding.add(response);
    response.once("close", () => {
      outstanding.delete(response);
      if (head.state !== "replied") head.state = "disconnected";
    });
    if (paused.includes(input)) {
      if (preview && body.stream) {
        startModelStream(response, { id: `chatcmpl-${requests.length}`, model: "recovery-fixture" }).write({ content: preview });
      }
      return;
    }
    let message = { role: "assistant", content: "Completed" };
    if (approvals.includes(input) && !messages.some(({ role }) => role === "tool")) {
      message = { role: "assistant", content: null, tool_calls: [{
        id: "action_write", type: "function", function: { name: "record_approved_write", arguments: "{}" },
      }] };
    }
    head.state = "replied";
    modelReply(response, body, message, {
      id: `chatcmpl-${requests.length}`, model: "recovery-fixture", usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    });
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
  return start(t, python, "packages/agent-core/worker/worker.py", {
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

async function workbench(t, runtime, { tools, logger, store = new Store(":memory:") } = {}) {
  const app = createApi({ store, runtime, token: ownerToken, logger, memories: store, compressor: new RecentTurns(),
    retriever: new KeywordMemories(), maxActiveRuns: 1, ...(tools ? { tools } : {}) });
  t.after(() => app.close());
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  return new HyperbotClient(origin, ownerToken);
}

function done(client, id) {
  return client.waitForRun(id, undefined, AbortSignal.timeout(15_000));
}

test("a replacement runtime can signal recovery through the shared execution contract", { timeout: 15_000 }, async (t) => {
  assert.equal(WorkerContinuationUnavailable, ContinuationUnavailable);
  assert.equal(AgentWorkerInterrupted, WorkerInterrupted);
  assert.equal(AgentWorkerUnavailable, WorkerUnavailable);
  const attempts = [];
  const canceled = [];
  const client = await workbench(t, {
    async execute({ runId, input }, { executionId }) {
      attempts.push([runId, executionId]);
      if (input === "Retry dispatch" && attempts.length === 1) throw new WorkerUnavailable();
      if (input === "Interrupted execution") throw new WorkerInterrupted("worker_disconnected");
      return { protocol: 1, runId, output: "Completed by replacement" };
    },
    async cancelExecution(runId, executionId) { canceled.push([runId, executionId]); },
  });
  const bot = await client.createBot("Replacement runtime", "Follow the task.");
  const retried = await client.createRun(bot.id, "Retry dispatch", randomUUID());
  const completed = await done(client, retried.id);
  assert.deepEqual([completed.id, completed.state, completed.output, completed.attempt],
    [retried.id, "succeeded", "Completed by replacement", 0]);
  assert.deepEqual(attempts.map(([runId]) => runId), [retried.id, retried.id]);
  assert.notEqual(attempts[0][1], attempts[1][1]);

  const interrupted = await client.createRun(bot.id, "Interrupted execution", randomUUID());
  const result = await done(client, interrupted.id);
  assert.deepEqual([result.state, result.error], ["interrupted", "worker_disconnected"]);
  assert.deepEqual(attempts.map(([runId]) => runId), [retried.id, retried.id, interrupted.id]);
  assert.deepEqual(canceled, [attempts[2]]);
});

async function verifyUndispatchedRecovery(t, stopSignal) {
  const model = await fixtureModel(t);
  const worker = await startWorker(t, model);
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-pre-dispatch-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const extension = join(folder, "wait-for-crash.mjs");
  const started = join(folder, "compressor-entered");
  await writeFile(extension, `
    import { writeFileSync } from "node:fs";
    export default {
      apiVersion: 1, id: "crash-fixture", version: "1",
      plugins: [{ id: "agent-context", version: "1", provides: [{ id: "context-compressor" }],
        activate(host) { host.provide({ id: "context-compressor" }, {
          id: "wait-for-crash", version: "1",
          compact() {
            writeFileSync(${JSON.stringify(started)}, "");
            return new Promise(() => {});
          },
        }); },
      }],
    };
  `);
  const launch = async (extensionPath = "") => start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_API_TOKEN: ownerToken, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: worker.address,
    HYPERBOT_DB: join(folder, "hyperbot.sqlite"), HYPERBOT_PORT: "0", HYPERBOT_MAX_ACTIVE_RUNS: "1",
    HYPERBOT_PROFILE: await writeProfile(folder, [extensionPath].filter(Boolean)), HYPERBOT_COMPOSIO_API_KEY: "",
    HYPERBOT_COMPOSIO_TOOLKITS: "",
  }, "Hyperbot API listening at ");
  const initial = await launch(extension);
  const before = new HyperbotClient(initial.address, ownerToken);
  const bot = await before.createBot("Reporter", "Follow the task.");
  const conversation = await before.createConversation(bot.id);
  const seed = await before.sendMessage(conversation.id, "Seed conversation history", randomUUID());
  assert.equal((await done(before, seed.id)).state, "succeeded");
  const key = randomUUID();
  const input = "Accepted before context preparation completes";
  const receipt = await before.sendMessage(conversation.id, input, key);
  await waitUntil(() => existsSync(started), "context compressor to start before Worker dispatch");
  assert.equal((await before.getRun(receipt.id)).state, "running");
  assert.equal(model.requests.filter((request) => request.input === input).length, 0);

  const exited = once(initial.child, "exit", { signal: AbortSignal.timeout(12_000) });
  initial.child.kill(stopSignal);
  assert.deepEqual(await exited, stopSignal === "SIGKILL" ? [null, "SIGKILL"] : [0, null]);
  const restarted = await launch();
  const after = new HyperbotClient(restarted.address, ownerToken);
  const resolved = await done(after, receipt.id);
  assert.deepEqual([resolved.state, resolved.output, resolved.attempt], ["succeeded", "Completed", 0]);
  assert.equal((await after.sendMessage(conversation.id, input, key)).id, receipt.id);
  const messages = await after.conversationMessages(conversation.id);
  assert.equal(messages.filter((message) => message.authorKind === "user" && message.text === input).length, 1);
  assert.equal(messages.filter((message) => message.authorKind === "bot" && message.runId === receipt.id).length, 1);
  assert.deepEqual((await Array.fromAsync(after.events(receipt.id))).filter(({ type }) => type === "run.state_changed").map(({ state }) => state),
    ["queued", "running", "queued", "running", "succeeded"]);
  assert.equal(model.requests.filter((request) => request.input === input).length, 1);
}

test("a host crash before dispatch reclaims the same persisted run without repeating its input", { timeout: 35_000 },
  (t) => verifyUndispatchedRecovery(t, "SIGKILL"));
test("a graceful host shutdown before dispatch reclaims the same persisted run", { timeout: 35_000 },
  (t) => verifyUndispatchedRecovery(t, "SIGTERM"));

test("graceful host shutdown stops the current Worker execution and retains queued work", { timeout: 30_000 }, async (t) => {
  const model = await fixtureModel(t, { paused: ["Model waiting at shutdown"] });
  const worker = await startWorker(t, model);
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-host-shutdown-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const launch = () => start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_API_TOKEN: ownerToken, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: worker.address,
    HYPERBOT_DB: join(directory, "hyperbot.sqlite"), HYPERBOT_PORT: "0", HYPERBOT_MAX_ACTIVE_RUNS: "1",
    HYPERBOT_COMPOSIO_API_KEY: "",
    HYPERBOT_COMPOSIO_TOOLKITS: "",
  }, "Hyperbot API listening at ");
  const initial = await launch();
  const before = new HyperbotClient(initial.address, ownerToken);
  const bot = await before.createBot("Reporter", "Follow the task.");
  const active = await before.createRun(bot.id, "Model waiting at shutdown", randomUUID());
  const request = await model.waitFor(active.input);
  const queued = await before.createRun(bot.id, "Waiting in queue at shutdown", randomUUID());
  assert.equal((await before.getRun(queued.id)).state, "queued");

  const exited = once(initial.child, "exit", { signal: AbortSignal.timeout(12_000) });
  initial.child.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
  await waitUntil(() => request.state === "disconnected", "Worker to release its upstream request");

  const recovered = new HyperbotClient((await launch()).address, ownerToken);
  const interrupted = await recovered.getRun(active.id);
  assert.deepEqual([interrupted.state, interrupted.error], ["interrupted", "host_restarted"]);
  assert.equal((await done(recovered, queued.id)).output, "Completed");
  assert.equal(model.requests.filter(({ input }) => input === active.input).length, 1);
  assert.equal(model.requests.filter(({ input }) => input === queued.input).length, 1);
});

test("a host crash during streaming clears the preview and replays the terminal result once", { timeout: 40_000 }, async (t) => {
  const input = "Write the initial preview";
  const preview = "Partial answer 📦";
  const model = await fixtureModel(t, { paused: [input], preview });
  const worker = await startWorker(t, model);
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-stream-recovery-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const launch = () => start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_API_TOKEN: ownerToken, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: worker.address,
    HYPERBOT_DB: join(folder, "hyperbot.sqlite"), HYPERBOT_PORT: "0", HYPERBOT_MAX_ACTIVE_RUNS: "1",
    HYPERBOT_PROFILE: "application", HYPERBOT_COMPOSIO_API_KEY: "", HYPERBOT_COMPOSIO_TOOLKITS: "",
  }, "Hyperbot API listening at ");
  const initial = await launch();
  const before = new HyperbotClient(initial.address, ownerToken);
  const outsiderApp = await before.createApplication("Other workbench", ["bots"]);
  const outsiderUser = await before.createUser("Other user");
  const outsiderToken = await before.issueAppCredential(outsiderApp.id, outsiderUser.id);
  const bot = await before.createBot("Reporter", "Follow the task.");
  const conversation = await before.createConversation(bot.id);
  const key = randomUUID();
  const active = await before.sendMessage(conversation.id, input, key);
  const signal = AbortSignal.timeout(18_000);
  let cursor;
  for await (const event of before.events(active.id, 0, signal)) {
    if (event.type !== "run.output_changed") continue;
    assert.deepEqual(event.change, { revision: 1, delta: preview });
    cursor = event.id;
    break;
  }
  assert(cursor, "The client observed a committed preview before the crash");
  assert.equal((await before.getRun(active.id)).outputPreview, preview);
  const queuedInput = "Finish the next report";
  const queued = await before.sendMessage(conversation.id, queuedInput, randomUUID());
  assert.equal((await before.getRun(queued.id)).state, "queued");

  const exited = once(initial.child, "exit", { signal });
  initial.child.kill("SIGKILL");
  assert.deepEqual(await exited, [null, "SIGKILL"]);
  const recovered = await launch();
  const upstream = await model.waitFor(input);
  await waitUntil(() => upstream.state === "disconnected", "the old model stream to close");
  const after = new HyperbotClient(recovered.address, ownerToken);
  const outsider = new HyperbotClient(recovered.address, outsiderToken);
  await assert.rejects(outsider.events(active.id, cursor, signal).next(), { status: 404 });
  const replay = await Array.fromAsync(after.events(active.id, cursor, signal));
  assert.deepEqual(replay.map((event) => [event.type, event.change ?? event.state]), [
    ["run.output_changed", { revision: 2, delta: null }],
    ["run.state_changed", "interrupted"],
  ]);
  assert(replay[0].id > cursor && replay[1].id > replay[0].id);
  assert.deepEqual(await Array.fromAsync(after.events(active.id, replay[1].id, signal)), []);
  const interrupted = await after.getRun(active.id);
  assert.deepEqual([interrupted.error, interrupted.output, interrupted.outputPreview, interrupted.outputRevision],
    ["host_restarted", null, null, 2]);
  assert.equal((await after.sendMessage(conversation.id, input, key)).id, active.id);
  const finished = await done(after, queued.id);
  assert.deepEqual([finished.state, finished.output], ["succeeded", "Completed"]);
  const replies = (await after.conversationMessages(conversation.id)).filter(({ authorKind }) => authorKind === "bot");
  assert.deepEqual(replies.map(({ runId, text }) => [runId, text]), [[queued.id, "Completed"]]);
  assert.deepEqual(model.requests.map(({ input }) => input), [input, queuedInput]);
});

test("a Worker crash preserves durable approvals and a missing checkpoint blocks side effects", { timeout: 55_000 }, async (t) => {
  const model = await fixtureModel(t, { paused: ["In-flight run"],
    approvals: ["Old approval", "Unanswered", "Missing continuation", "Fresh approval"] });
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
  const client = await workbench(t, runtime, { tools, store });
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
  assert.equal((await done(client, old.id)).state, "succeeded");
  assert.deepEqual(await client.listActions(old.id), []);
  assert.equal((await client.getRun(unanswered.id)).state, "waiting_user");
  assert.equal((await client.listActions(unanswered.id))[0].id, unansweredAction.id);
  await client.resolveAction(unansweredAction.id, { decision: "approve" });
  assert.equal((await done(client, unanswered.id)).state, "succeeded");
  const completed = await done(client, queued.id);
  assert.equal(completed.state, "succeeded");
  assert.equal(completed.output, "Completed");
  assert.equal(writes, 2);
  assert.equal(model.requests.filter(({ input }) => input === "In-flight run").length, 1);
  assert.equal(model.requests.filter(({ input }) => input === "Pending start").length, 1);
  assert.deepEqual((await Array.fromAsync(client.events(queued.id)))
    .filter(({ type }) => type === "run.state_changed").map(({ state }) => state), ["queued", "running", "succeeded"]);

  const abandoned = await submit("Missing continuation");
  const abandonedAction = await action(abandoned.id);
  store.db.prepare("DELETE FROM agent_windows WHERE run_id = ?").run(abandoned.id);
  await client.resolveAction(abandonedAction.id, { decision: "approve" });
  assert.equal((await done(client, abandoned.id)).error, "continuation_unavailable");
  assert.equal(writes, 2);

  const fresh = await submit("Fresh approval");
  await client.resolveAction((await action(fresh.id)).id, { decision: "approve" });
  assert.equal((await done(client, fresh.id)).state, "succeeded");
  assert.equal(writes, 3);
});

test("Worker deduplicates execution IDs and keeps scoped cancellation separate from a newer attempt", { timeout: 35_000 }, async (t) => {
  const model = await fixtureModel(t, { paused: ["New execution"], approvals: ["Park before cancellation"] });
  const worker = await startWorker(t, model);
  const origin = new URL(worker.address);
  const runtime = new WorkerRuntime(origin, workerToken);
  const instance = await runtime.workerId();
  const executionId = randomUUID();
  const runId = randomUUID();
  const base = { protocol: 1, runId, bot: { id: "bot", name: "Bot", instructions: "Respond." }, history: [], memories: [],
    tools: [{ name: "record_approved_write", version: "1", description: "Record one approved write.", effect: "write",
      parameters: { type: "object", properties: {} } }] };
  const post = (path, body, id) => fetch(new URL(`/internal/v1/${path}`, origin), {
    method: "POST", headers: { authorization: `Bearer ${workerToken}`, "x-hyperbot-worker-id": instance,
      ...(id ? { "x-hyperbot-execution-id": id } : {}), "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const windows = new Map();
  const host = createServer(async (request, response) => {
    assert.equal(request.url, "/internal/v1/agent-state");
    const { operation, key, data } = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    let value = null;
    if (operation === "put") { windows.set(key, data); value = true; }
    if (operation === "get") value = windows.get(key) ?? null;
    if (operation === "admit") value = true;
    if (operation === "read") value = [];
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ value }));
  });
  await new Promise((resolve) => host.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => host.close(resolve)));
  const grant = (id, sessionId = id) => ({
    url: `http://127.0.0.1:${host.address().port}/internal/v1/agent-state`, token: "a".repeat(64),
    executionId: id, sessionId, principalId: "test-owner", principalName: "Test owner", receivedAt: "2027-01-01T00:00:00Z",
  });
  const invoke = (input, id = executionId) => post("execute", { ...base, input, agentHost: grant(id) }, id);
  const withoutGrant = await post("execute", { ...base, input: "Invalid standalone execution" }, executionId);
  assert.equal(withoutGrant.status, 400);
  await withoutGrant.body.cancel();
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

  const beforeAcceptance = randomUUID();
  const missingExecution = await post("cancel-execution", { protocol: 1, runId });
  assert.equal(missingExecution.status, 400);
  assert.deepEqual(await missingExecution.json(), { error: "invalid_execution_id" });
  await runtime.cancelExecution(runId, beforeAcceptance, instance);
  const blocked = await invoke("Cancelled before acceptance", beforeAcceptance);
  assert.equal(blocked.status, 409);
  assert.deepEqual(await blocked.json(), { error: "execution_cancelled" });

  const parkedId = randomUUID();
  const parked = await invoke("Park before cancellation", parkedId);
  assert.equal(parked.status, 200);
  const { continuation } = await parked.json();
  assert.match(continuation, /^[a-f0-9]{32}$/);
  const resumeExecution = randomUUID();
  const persistent = { previousExecutionId: parkedId, request: { ...base, input: "Park before cancellation" },
    agentHost: grant(resumeExecution, parkedId) };
  await runtime.validateContinuation(runId, continuation, instance, { executionId: resumeExecution, nativeResume: persistent });
  await assert.rejects(runtime.cancelExecution(randomUUID(), parkedId, instance), /HTTP 409/);
  await runtime.cancelExecution(runId, parkedId, instance);
  // The host owns checkpoints and revokes them independently of the Worker receipt.
  windows.delete(`pa:bot:${parkedId}:state`);
  const expiredPause = await post("continuation", { protocol: 1, runId, continuation, persistent }, resumeExecution);
  assert.equal(expiredPause.status, 410);
  assert.deepEqual(await expiredPause.json(), { error: "continuation_unavailable" });
  const parkedReplay = await invoke("Park before cancellation", parkedId);
  assert.equal(parkedReplay.status, 409);
  assert.deepEqual(await parkedReplay.json(), { error: "execution_cancelled" });

  const nextReply = invoke("New execution", randomUUID());
  const current = await model.waitFor("New execution");
  await runtime.cancelExecution(runId, parkedId, instance);
  assert.equal(current.state, "received");
  const busy = await invoke("Concurrent execution", randomUUID());
  assert.equal(busy.status, 503);
  assert.deepEqual(await busy.json(), { error: "worker_busy" });
  await runtime.cancel(runId, instance);
  const cancelled = await nextReply;
  assert.equal(cancelled.status, 409);
  assert.deepEqual(await cancelled.json(), { error: "execution_cancelled" });
  await waitUntil(() => current.state === "disconnected", "the explicitly cancelled request to disconnect");
  const afterCancellation = await invoke("Cancelled run restarted", randomUUID());
  assert.equal(afterCancellation.status, 409);
  assert.deepEqual(await afterCancellation.json(), { error: "execution_cancelled" });
  assert.deepEqual(model.requests.map(({ input }) => input), ["Execute once", "Park before cancellation", "New execution"]);
});

test("caller timeout stops one execution and lets automation retry on the same Worker", { timeout: 45_000 }, async (t) => {
  const paused = [];
  const model = await fixtureModel(t, { paused });
  const worker = await startWorker(t, model);
  const mode = "PersistentAgent";
  const diagnostics = [];
  const logger = { level: "info", stream: { write(line) { diagnostics.push(JSON.parse(line)); } } };
  const client = await workbench(t, new WorkerRuntime(new URL(worker.address), workerToken, 2_000), { logger });
  const bot = await client.createBot("Timeout fixture", "Answer accurately.");
  const warmup = await client.createRun(bot.id, `Ready for ${mode}`, randomUUID());
  assert.equal((await done(client, warmup.id)).state, "succeeded");
  const instruction = `Slow ${mode} execution`;
  paused.push(instruction);
  const schedule = await client.createSchedule({ botId: bot.id, name: "Timeout retry", instruction, timeZone: "UTC",
    cadence: "once", startAtLocal: "2099-01-01T00:00" });
  const { runId } = await client.runScheduleNow(schedule.id, "first-run");
  const upstream = await model.waitFor(instruction);
  const queued = await client.createRun(bot.id, `After ${mode} timeout`, randomUUID());
  const stopped = await done(client, runId);
  assert.equal(stopped.state, "interrupted");
  assert.equal(stopped.error, "worker_timeout");
  await waitUntil(() => upstream.state === "disconnected", "the model request to be cancelled");
  assert.equal((await client.runSummary(runId)).canRetryAutomation, true);
  paused.length = 0;
  const retries = await Promise.all([client.retryAutomation(runId, "retry"), client.retryAutomation(runId, "retry")]);
  assert.deepEqual(retries.map(({ id, attempt }) => [id, attempt]), [[runId, 1], [runId, 1]]);
  assert.equal((await done(client, queued.id)).state, "succeeded");
  const retried = await done(client, runId);
  assert.deepEqual([retried.id, retried.attempt, retried.state, retried.output], [runId, 1, "succeeded", "Completed"]);
  assert.deepEqual(model.requests.filter(({ input }) => input === instruction).map(({ state }) => state), ["disconnected", "replied"]);
  const states = diagnostics.filter((entry) => entry.event === "run.state_changed" && entry.runId === runId);
  const first = states.find(({ attempt, state }) => attempt === 0 && state === "running");
  const interrupted = states.find(({ state }) => state === "interrupted");
  const success = states.find(({ state }) => state === "succeeded");
  assert.match(first.executionId, /^[0-9a-f-]{36}$/);
  assert.deepEqual([interrupted.executionId, interrupted.workerId], [first.executionId, first.workerId]);
  assert.equal(success.workerId, first.workerId);
  assert.notEqual(success.executionId, first.executionId);
});

test("revoking an approval or a running automation lets it retry on the same Worker after reauthorization", { timeout: 35_000 }, async (t) => {
  const instruction = "Run the tool after authorization is restored";
  const activeInput = "Finish after group access is restored";
  const paused = [activeInput];
  const model = await fixtureModel(t, { paused, approvals: [instruction] });
  const worker = await startWorker(t, model);
  const runtime = new WorkerRuntime(new URL(worker.address), workerToken);
  const blanketCancellation = t.mock.method(runtime, "cancel");
  let writes = 0;
  const tools = new ToolRegistry([{
    definitions: () => [{ name: "record_approved_write", version: "1", description: "Record one approved write.",
      effect: "write", parameters: { type: "object", additionalProperties: false } }],
    async execute() { writes++; return { content: "Write recorded." }; },
  }]);
  const client = await workbench(t, runtime, { tools });
  const bot = await client.createBot("Reporter", "Follow the task.");
  const tool = "record_approved_write";
  await client.setBotTool(bot.id, tool, true);
  const schedule = await client.createSchedule({ botId: bot.id, name: "Retry after reauthorization", instruction,
    cadence: "once", timeZone: "UTC", startAtLocal: "2099-01-01T00:00" });
  const { runId } = await client.runScheduleNow(schedule.id, randomUUID());
  const original = await waitUntil(async () => (await client.listActions(runId))[0], "first approval");
  await client.setBotTool(bot.id, tool, false);
  const stopped = await done(client, runId);
  assert.deepEqual([stopped.state, stopped.error], ["failed", "execution_authorization_revoked"]);
  // If the host sent a run-wide cancellation, let the Worker receive it before retrying.
  await Promise.all(blanketCancellation.mock.calls.map(({ result }) => result));
  await client.setBotTool(bot.id, tool, true);
  await waitUntil(async () => (await client.runSummary(runId)).canRetryAutomation, "automation retry to become available");
  assert.equal((await client.retryAutomation(runId, randomUUID(), 0)).attempt, 1);
  const second = await waitUntil(async () => {
    const run = await client.getRun(runId);
    assert.notEqual(run.state, "failed", "A revoked attempt must not cancel the retry");
    return (await client.listActions(runId))[0];
  }, "approval for the new attempt");
  assert.notEqual(second.id, original.id);
  await assert.rejects(client.resolveAction(original.id, { decision: "approve" }), { status: 409 });
  await client.resolveAction(second.id, { decision: "approve" });
  const finished = await done(client, runId);
  assert.deepEqual([finished.state, finished.output, writes], ["succeeded", "Completed", 1]);

  const group = await client.createGroup("Reports");
  await client.addGroupMember(group.id, "bot", bot.id);
  const activeSchedule = await client.createSchedule({ botId: bot.id, groupId: group.id, name: "Retry after group access returns",
    instruction: activeInput, cadence: "once", timeZone: "UTC", startAtLocal: "2099-01-01T00:00" });
  const { runId: groupRun } = await client.runScheduleNow(activeSchedule.id, randomUUID());
  const upstream = await model.waitFor(activeInput);
  await client.removeGroupMember(group.id, "bot", bot.id);
  await waitUntil(() => upstream.state === "disconnected", "the revoked Worker execution to stop");
  assert.equal((await done(client, groupRun)).error, "execution_authorization_revoked");
  await client.addGroupMember(group.id, "bot", bot.id);
  await waitUntil(async () => (await client.runSummary(groupRun)).canRetryAutomation, "group retry to become available");
  paused.length = 0;
  assert.equal((await client.retryAutomation(groupRun, randomUUID(), 0)).attempt, 1);
  assert.equal((await done(client, groupRun)).output, "Completed");
  assert.deepEqual((await client.listGroupMessages(group.id)).filter(({ authorKind }) => authorKind === "bot")
    .map(({ runId: id, text }) => [id, text]), [[groupRun, "Completed"]]);
  assert.equal(blanketCancellation.mock.callCount(), 0);
});

test("queued work resumes after Worker readiness returns without another submission", { timeout: 12_000 }, async (t) => {
  const probedUnavailable = Promise.withResolvers();
  const executions = [];
  let workerAvailable = false;
  const client = await workbench(t, {
    async workerId() {
      if (workerAvailable) return "a".repeat(32);
      probedUnavailable.resolve();
      return null;
    },
    async execute({ runId }) {
      executions.push(runId);
      return { protocol: 1, runId, output: "Worker recovered." };
    },
  });
  const bot = await client.createBot("Bot", "Run after the Worker becomes ready.");
  const queued = await client.createRun(bot.id, "Wait in the queue", randomUUID());
  await probedUnavailable.promise;
  assert.equal((await client.getRun(queued.id)).state, "queued");
  assert.deepEqual(executions, []);
  workerAvailable = true;
  const finished = await client.waitForRun(queued.id, undefined, AbortSignal.timeout(3_500));
  assert.deepEqual([finished.id, finished.output], [queued.id, "Worker recovered."]);
  assert.deepEqual(executions, [queued.id]);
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
  const transport = new WorkerRuntime(new URL(`http://127.0.0.1:${server.address().port}`), workerToken);
  const client = await workbench(t, {
    workerId: transport.workerId.bind(transport),
    execute: transport.execute.bind(transport),
  });
  const bot = await client.createBot("Bot", "Answer.");
  const job = await client.createRun(bot.id, "Retry before acceptance", randomUUID());
  assert.equal((await done(client, job.id)).output, "Accepted once");
  assert.deepEqual(attempts.map(({ runId, workerId }) => [runId, workerId]), [[job.id, first], [job.id, next]]);
  assert.notEqual(attempts[0].executionId, attempts[1].executionId);
  assert.deepEqual((await Array.fromAsync(client.events(job.id))).map(({ state }) => state),
    ["queued", "running", "queued", "running", "succeeded"]);
});

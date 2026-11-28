import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HyperbotClient, HyperbotHttpError } from "../packages/sdk/dist/index.js";
import { Store } from "../apps/server/dist/store.js";

const apiToken = "test-api-token-for-local-ci";
const workerToken = "test-worker-token-for-local-ci";
const python = process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python";

async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, "exit");
  child.kill();
  const timeout = setTimeout(() => child.kill("SIGKILL"), 4_000);
  try {
    await exit;
  } finally {
    clearTimeout(timeout);
  }
}

async function start(testContext, executable, file, env, label) {
  const child = spawn(executable, [file], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  testContext.after(() => stop(child));
  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-8_000); });
  const address = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`${label} startup timed out: ${stdout}${stderr}`)), 60_000);
    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`${label} exited (${code}): ${stderr}`));
    });
    child.stdout.on("data", (chunk) => {
      stdout = (stdout + chunk).slice(-8_000);
      const completeLines = stdout.split("\n").slice(0, -1);
      const line = completeLines.find((text) => text.startsWith(label) && /http:\/\/127\.0\.0\.1:\d+$/.test(text));
      if (line) {
        clearTimeout(timeout);
        resolve(line.slice(label.length));
      }
    });
  });
  return { child, address, diagnostics: () => stdout + stderr };
}

test("pure SDK deployment executes via Agent Core, isolates context and replays durable state", { timeout: 110_000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-test-"));
  t.after(() => rm(folder, { recursive: true, force: true }));

  const upstreamRequests = [];
  const model = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    upstreamRequests.push(body);
    if (body.messages.at(-1).content === "make upstream fail") {
      response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "fixture error" } }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      id: "chatcmpl-hyperbot-fixture", object: "chat.completion", created: 1, model: "hyperbot-fixture",
      choices: [{ index: 0, message: { role: "assistant", content: `reply-${upstreamRequests.length}` }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    }));
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => model.close(resolve)));

  const worker = await start(t, python, "workers/agent/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken,
    HYPERBOT_WORKER_PORT: "0",
    HYPERBOT_MODEL: "hyperbot-fixture",
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`,
    HYPERBOT_MODEL_KEY: "loopback-fixture",
  }, "Hyperbot worker listening at ");
  const db = join(folder, "hyperbot.sqlite");
  const serverEnv = {
    HYPERBOT_PORT: "0",
    HYPERBOT_API_TOKEN: apiToken,
    HYPERBOT_WORKER_TOKEN: workerToken,
    HYPERBOT_WORKER_URL: worker.address,
    HYPERBOT_DB: db,
  };
  const startServer = () => start(t, process.execPath, "apps/server/dist/main.js", serverEnv, "Hyperbot API listening at ");
  const server = await startServer();
  const client = new HyperbotClient(server.address, apiToken);
  assert.equal((await client.capabilities()).execution, "openjiuwen");
  await assert.rejects(new HyperbotClient(server.address, "wrong").listBots(), (error) =>
    error instanceof HyperbotHttpError && error.status === 401);
  const badWorkerRequest = await fetch(new URL("/internal/v1/execute", worker.address), {
    method: "POST", headers: { authorization: `Bearer ${workerToken}` }, body: '{"protocol":2}',
  });
  assert.equal(badWorkerRequest.status, 400);
  await badWorkerRequest.body.cancel();

  const a = await client.createBot("A", "You are bot A.");
  const b = await client.createBot("B", "You are bot B.");
  const memory = await client.addMemory(a.id, "apples from orchard");
  assert.deepEqual(await client.listMemories(b.id), []);
  await assert.rejects(client.deleteMemory(b.id, memory.id), { status: 404 });

  const conversation = await client.createConversation(a.id);
  const firstKey = randomUUID();
  const first = await client.sendMessage(conversation.id, "first apples", firstKey);
  const repeated = await client.sendMessage(conversation.id, "first apples", firstKey);
  assert.equal(first.id, repeated.id);
  await assert.rejects(client.sendMessage(conversation.id, "different", firstKey), { status: 409 });

  const second = await client.sendMessage(conversation.id, "second apples", randomUUID());
  const states = [];
  const finished = await client.waitForRun(first.id, (event) => states.push(event.state), AbortSignal.timeout(20_000));
  assert.equal(finished.state, "succeeded", worker.diagnostics());
  assert.equal(finished.output, "reply-1");
  assert.deepEqual(states, ["queued", "running", "succeeded"]);
  assert.equal((await client.waitForRun(second.id, undefined, AbortSignal.timeout(10_000))).output, "reply-2", worker.diagnostics());
  const events = await Array.fromAsync(client.events(first.id));
  assert.deepEqual((await Array.fromAsync(client.events(first.id, events[0].id))).map((event) => event.state),
    ["running", "succeeded"]);
  assert.deepEqual(await Array.fromAsync(client.events(first.id, events.at(-1).id)), []);
  assert.equal((await client.listRuns(conversation.id)).length, 2);
  assert.deepEqual(JSON.parse(upstreamRequests[0].messages.at(-1).content).bot_notes, ["apples from orchard"]);
  assert.deepEqual(JSON.parse(upstreamRequests[1].messages.at(-1).content).prior_turns,
    [{ input: "first apples", output: "reply-1" }]);

  const other = await client.createRun(b.id, "other apples", randomUUID());
  assert.equal((await client.waitForRun(other.id, undefined, AbortSignal.timeout(10_000))).output, "reply-3");
  assert.equal(upstreamRequests[2].messages.at(-1).content, "other apples");
  await client.deleteMemory(a.id, memory.id);
  const fresh = await client.createRun(a.id, "fresh apples", randomUUID());
  assert.equal((await client.waitForRun(fresh.id, undefined, AbortSignal.timeout(10_000))).output, "reply-4");
  assert.equal(upstreamRequests[3].messages.at(-1).content, "fresh apples");

  const failed = await client.createRun(a.id, "make upstream fail", randomUUID());
  assert.equal((await client.waitForRun(failed.id, undefined, AbortSignal.timeout(10_000))).error, "execution_failed");
  await stop(server.child);
  const preparation = new Store(db);
  const interrupted = preparation.enqueue(a.id, null, "interrupted", randomUUID()).run;
  assert.equal(preparation.claim().id, interrupted.id);
  const queued = preparation.enqueue(a.id, null, "queued", randomUUID()).run;
  preparation.close();

  const restarted = await startServer();
  const reopened = new HyperbotClient(restarted.address, apiToken);
  assert.equal((await reopened.getRun(first.id)).output, "reply-1");
  assert.deepEqual(await reopened.listMemories(a.id), []);
  assert.equal((await reopened.getRun(interrupted.id)).state, "interrupted");
  assert.equal((await reopened.waitForRun(queued.id, undefined, AbortSignal.timeout(10_000))).state, "succeeded");
  assert.equal(upstreamRequests.filter((item) => item.messages.at(-1).content === "interrupted").length, 0);
});

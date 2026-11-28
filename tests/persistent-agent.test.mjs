import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { startModelStream } from "./support/openai.mjs";
import { start } from "./support/process.mjs";

async function listen(t, server, release = () => {}) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    release();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test("native PersistentAgent commits its window and output before the Worker responds", { timeout: 40_000 }, async (t) => {
  const dirname = await mkdtemp(join(tmpdir(), "hyperbot-native-"));
  t.after(() => rm(dirname, { recursive: true, force: true }));
  const path = join(dirname, "test.sqlite");
  const release = Promise.withResolvers();
  const releaseCancelledModel = Promise.withResolvers();
  const modelDisconnected = Promise.withResolvers();
  const requests = [];
  const model = await listen(t, createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push(body);
    const stream = startModelStream(response, { id: `persistent-${requests.length}`, model: "persistent-fixture" });
    stream.write({ content: "First segment" });
    if (body.messages.some(({ role, content }) => role === "user" && typeof content === "string" && content.includes("Cancel the active model"))) {
      response.once("close", () => { if (!response.writableFinished) modelDisconnected.resolve(); });
      await releaseCancelledModel.promise;
      if (response.destroyed) return;
    } else await release.promise;
    stream.write({ content: " and final." });
    stream.finish();
  }), () => { release.resolve(); releaseCancelledModel.resolve(); });
  const nodeToken = "persistent-base-token-local";
  const workerToken = "persistent-worker-token-local";
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "workers/agent/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: "persistent-fixture",
    HYPERBOT_MODEL_URL: `${model}/v1`, HYPERBOT_MODEL_KEY: "loopback-fixture",
  }, "Hyperbot worker listening at ");
  const grants = [];
  const committedBeforeHostExit = Promise.withResolvers();
  const releaseLostReply = Promise.withResolvers();
  let disconnected = false;
  const proxy = await listen(t, createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const headers = new Headers();
    for (const name of ["authorization", "content-type", "accept", "x-hyperbot-execution-id", "x-hyperbot-worker-id"]) {
      if (typeof request.headers[name] === "string") headers.set(name, request.headers[name]);
    }
    try {
      const parsed = request.url === "/internal/v1/execute" ? JSON.parse(body) : null;
      if (parsed?.agentHost) grants.push(parsed.agentHost);
      const upstream = await fetch(new URL(request.url, worker.address), { method: request.method, headers, body });
      if (parsed?.input === "Recover the committed output") {
        await upstream.arrayBuffer();
        disconnected = true;
        response.destroy();
        return;
      }
      if (parsed?.input === "Recover after host restart") {
        await upstream.arrayBuffer();
        committedBeforeHostExit.resolve();
        await releaseLostReply.promise;
        response.destroy();
        return;
      }
      response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
      for await (const chunk of upstream.body) response.write(chunk);
      response.end();
    } catch { response.destroy(); }
  }), releaseLostReply.resolve);
  const startHost = () => start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_PORT: "0", HYPERBOT_API_TOKEN: nodeToken, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: proxy,
    HYPERBOT_DB: path, HYPERBOT_PERSISTENT_AGENT: "1",
  }, "Hyperbot API listening at ");
  let host = await startHost();
  let client = new HyperbotClient(host.address, nodeToken);
  const bot = await client.createBot("Writer", "Use the requested output format.");
  const active = await client.createRun(bot.id, "Write a test answer", randomUUID());
  try {
    let delta;
    for await (const event of client.events(active.id, 0, AbortSignal.timeout(12_000))) {
      if (event.type === "run.output_changed" && event.change.delta) { delta = event.change.delta; break; }
    }
    assert.equal(delta, "First segment", worker.diagnostics());
    assert.equal((await client.getRun(active.id)).state, "running");
    const [grant] = grants;
    const probe = await fetch(grant.url, { method: "POST", headers: { "content-type": "application/json",
      authorization: `Bearer ${grant.token}` }, body: JSON.stringify({ operation: "get", key: "pa:another-bot:another-run:state" }) });
    assert.equal(probe.status, 400);
    assert.deepEqual(requests[0].tools.map(({ function: tool }) => tool.name), ["search_session_history"]);
  } finally { release.resolve(); }

  const finish = (id) => client.waitForRun(id, undefined, AbortSignal.timeout(10_000));
  const first = await finish(active.id);
  assert.equal(first.output, "First segment and final.", worker.diagnostics());
  const second = await client.createRun(bot.id, "Recover the committed output", randomUUID());
  assert.equal((await finish(second.id)).output, first.output);
  assert(disconnected);
  assert.equal(requests.length, 2);
  const expiredGrant = grants.at(-1);
  const revoked = await fetch(expiredGrant.url, { method: "POST", headers: { "content-type": "application/json",
    authorization: `Bearer ${expiredGrant.token}` }, body: JSON.stringify({ operation: "read", executionId: expiredGrant.executionId }) });
  assert.equal(revoked.status, 401);

  const restarting = await client.createRun(bot.id, "Recover after host restart", randomUUID());
  try {
    await Promise.race([committedBeforeHostExit.promise, sleep(10_000, undefined, { ref: false })
      .then(() => assert.fail("PersistentAgent did not finish before the simulated host crash"))]);
    assert.equal((await client.getRun(restarting.id)).state, "running");
    const exited = once(host.child, "exit");
    host.child.kill("SIGKILL");
    await exited;
  } finally { releaseLostReply.resolve(); }
  host = await startHost();
  client = new HyperbotClient(host.address, nodeToken);
  assert.equal((await client.getRun(second.id)).output, first.output);
  assert.equal((await finish(restarting.id)).output, first.output);
  assert.equal(requests.length, 3);

  const cancelled = await client.createRun(bot.id, "Cancel the active model", randomUUID());
  for await (const event of client.events(cancelled.id, 0, AbortSignal.timeout(10_000))) {
    if (event.type === "run.output_changed" && event.change.delta) break;
  }
  try {
    assert.equal((await client.cancelRun(cancelled.id)).state, "cancelled");
    await Promise.race([modelDisconnected.promise, sleep(8_000, undefined, { ref: false })
      .then(() => assert.fail("The cancelled model stream remained connected"))]);
  } finally { releaseCancelledModel.resolve(); }

  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const events = db.prepare("SELECT type FROM agent_events WHERE run_id = ? ORDER BY local_seq").all(second.id).map(({ type }) => type);
    assert.deepEqual(events, ["execution.started", "model.completed", "output.proposed", "execution.final"]);
    const window = db.prepare("SELECT value FROM agent_windows WHERE run_id = ? AND key LIKE '%:state'").get(second.id);
    assert(window.value.includes(first.output));
    const result = db.prepare("SELECT usage FROM agent_model_calls WHERE run_id = ?").get(second.id);
    assert(["known", "unknown"].includes(JSON.parse(result.usage).status));
    assert.equal(db.prepare("SELECT 1 FROM agent_events WHERE run_id = ? AND type = 'execution.final'").get(cancelled.id), undefined);
  } finally { db.close(); }
});

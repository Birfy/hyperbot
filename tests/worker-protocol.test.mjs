import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import test from "node:test";
import { promisify } from "node:util";
import { WorkerRuntime } from "../packages/agent-core/dist/index.js";
import { agentHostReplySchemas, isWorkerMessage } from "../packages/agent-core/dist/index.js";

const fixtures = JSON.parse(await readFile(new URL("./fixtures/worker-protocol-v1.json", import.meta.url), "utf8"));
const sample = (name) => fixtures.find((entry) => entry.name === name).value;

test("TypeScript and Python accept the same versioned Worker protocol fixtures", async () => {
  for (const { name, schema, value, valid } of fixtures) {
    assert.equal(isWorkerMessage(schema, value), valid, name);
  }
  const { stdout } = await promisify(execFile)(process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python",
    ["tests/support/check-worker-protocol.py"]);
  assert.deepEqual(JSON.parse(stdout), agentHostReplySchemas);
});

test("WorkerRuntime validates wire messages before accepting or sending them", async (t) => {
  const request = sample("minimal execution");
  const answer = sample("completed result");
  const requests = [];
  const responses = [
    () => [sample("stream output"), sample("stream tool pause")],
    () => [sample("stream cannot pause and complete")],
    () => [sample("stream status outside contract")],
    () => [sample("stream timeout")],
    () => ({ ...answer, runId: "another-run" }),
    () => answer,
    () => ({ ...answer, runId: request.runId }),
  ];
  const server = createServer(async (req, response) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    requests.push(JSON.parse(Buffer.concat(parts).toString("utf8")));
    const result = responses.shift()();
    if (Array.isArray(result)) {
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      response.end(result.map((frame) => JSON.stringify(frame) + "\n").join(""));
    } else {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(result));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const runtime = new WorkerRuntime(new URL(`http://127.0.0.1:${server.address().port}`), "fixture-token");
  await assert.rejects(runtime.execute({ ...request, protocol: 2 }), /Invalid Worker execute request/);
  assert.equal(requests.length, 0);

  const output = [];
  const target = { onOutput: (text) => output.push(text) };
  assert.deepEqual(await runtime.execute(request, target), sample("pending tool calls"));
  assert.deepEqual(output, ["partial"]);
  await assert.rejects(runtime.execute(request, target), /Invalid Worker stream record/);
  await assert.rejects(runtime.execute(request, target), /Invalid Worker stream record/);
  await assert.rejects(runtime.execute(request, target), /worker_timeout/);
  await assert.rejects(runtime.execute(request), /Invalid Worker result/);
  assert.deepEqual(await runtime.execute(request), answer);
  await assert.rejects(runtime.cancel(request.runId), /Invalid Worker control reply/);
  assert.deepEqual(requests.slice(0, -1), Array(6).fill(request));
});

test("worker heartbeats keep a long step alive while a silent connection expires", async (t) => {
  const request = sample("minimal execution");
  const answer = sample("completed result");
  let silent = false;
  const server = createServer((req, res) => {
    req.resume();
    assert.equal(req.headers["x-hyperbot-stream-mode"], "progress");
    res.writeHead(200, { "content-type": "application/x-ndjson" }).flushHeaders();
    if (silent) return;
    const heartbeat = setInterval(() => res.write("\n"), 40);
    const finish = setTimeout(() => res.end(JSON.stringify({ type: "result", ...answer }) + "\n"), 600);
    res.on("close", () => { clearInterval(heartbeat); clearTimeout(finish); });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const runtime = new WorkerRuntime(new URL(`http://127.0.0.1:${server.address().port}`), "fixture-token", 250);
  const target = { onOutput: () => assert.fail("heartbeats must stay out of chat") };
  assert.deepEqual(await runtime.execute(request, target), answer);
  silent = true;
  await assert.rejects(runtime.execute(request, target), { code: "worker_timeout" });
});

test("a persistent continuation can validate beyond the default eight seconds", async (t) => {
  const request = sample("restorable continuation");
  const server = createServer(async (req, res) => {
    req.resume();
    assert.equal(req.url, "/internal/v1/continuation");
    await new Promise(resolve => setTimeout(resolve, 8500));
    res.end(JSON.stringify({ protocol: 1, runId: request.runId }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const old = process.env.HYPERBOT_WORKER_CONTROL_TIMEOUT_SECONDS;
  t.after(() => {
    if (old === undefined) delete process.env.HYPERBOT_WORKER_CONTROL_TIMEOUT_SECONDS;
    else process.env.HYPERBOT_WORKER_CONTROL_TIMEOUT_SECONDS = old;
  });
  process.env.HYPERBOT_WORKER_CONTROL_TIMEOUT_SECONDS = "240";
  const runtime = new WorkerRuntime(new URL(`http://127.0.0.1:${server.address().port}`), "test");
  await runtime.validateContinuation(request.runId, request.continuation, "worker", {
    executionId: request.persistent.agentHost.executionId, nativeResume: request.persistent,
  });
});

test("execution cancellation only falls back to run cancellation when allowed", async (t) => {
  const request = sample("minimal execution");
  const execution = "f7f1c61d-6e9a-4bdf-8c15-f0fdad71f348";
  const paths = [];
  let scopedStatus = 409;
  const server = createServer(async (req, response) => {
    const content = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    paths.push([req.url, req.headers["x-hyperbot-execution-id"], content]);
    if (req.url === "/internal/v1/cancel-execution") response.writeHead(scopedStatus).end();
    else response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(content));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const runtime = new WorkerRuntime(new URL(`http://127.0.0.1:${server.address().port}`), "fixture-token");
  await assert.rejects(runtime.cancelExecution(request.runId, execution), /HTTP 409/);
  scopedStatus = 404;
  await assert.rejects(runtime.cancelExecution(request.runId, execution, undefined, { executionOnly: true }), /HTTP 404/);
  await runtime.cancelExecution(request.runId, execution);
  const run = { protocol: 1, runId: request.runId };
  assert.deepEqual(paths, [
    ["/internal/v1/cancel-execution", execution, run],
    ["/internal/v1/cancel-execution", execution, run],
    ["/internal/v1/cancel-execution", execution, run],
    ["/internal/v1/cancel", undefined, run],
  ]);
});

test("a broken step stream reattaches to the accepted execution without repeating preview or dispatch", async t => {
  const request = sample("minimal execution");
  const answer = { ...sample("completed result"), runId: request.runId };
  const names = [], chunks = [], timings = [];
  const server = createServer(async (req, res) => {
    for await (const _ of req) { /* drain body */ }
    names.push(req.url);
    assert.equal(req.headers["x-hyperbot-worker-id"], "worker");
    assert.equal(req.headers["x-hyperbot-execution-id"], "step");
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    res.write(JSON.stringify({ type: "output", text: "partial" }) + "\n");
    if (req.url.endsWith("receipt")) res.write(JSON.stringify({ type: "result", ...answer }) + "\n");
    res.end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const runtime = new WorkerRuntime(new URL("http://127.0.0.1:" + server.address().port), "test");
  const result = await runtime.execute(request, { workerId: "worker", executionId: "step",
    onOutput: text => chunks.push(text), onReceiptRecovery: (start, end) => timings.push(end - start) });
  assert.deepEqual(result, answer);
  assert.deepEqual(names, ["/internal/v1/execute", "/internal/v1/execution-receipt"]);
  assert.deepEqual(chunks, ["partial"]);
  assert.equal(timings.length, 1);
});

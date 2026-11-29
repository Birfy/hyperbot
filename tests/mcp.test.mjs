import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { WorkerRuntime } from "../packages/agent-core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { mcpFixture } from "./support/mcp.mjs";
import { modelReply } from "./support/openai.mjs";
import { start, stop } from "./support/process.mjs";

test("native MCP tools enforce grants, approvals, server schema and single write submission", { timeout: 65_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-mcp-test-"));
  const fixture = await mcpFixture(directory);
  const token = randomBytes(32).toString("hex");
  const workerToken = randomBytes(32).toString("hex");
  let worker, server;
  const model = createServer(async (request, response) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    const reply = body.messages.findLast(({ role }) => role === "tool");
    const input = body.messages.findLast(({ role }) => role === "user").content;
    const tool = input.includes("Append") ? "mcp_bulletin_append" : "mcp_bulletin_read";
    const offered = body.tools?.some(({ function: entry }) => entry.name === tool);
    const message = offered && !reply ? {
      role: "assistant", content: null, tool_calls: [{
        id: "call-bulletin", type: "function", function: { name: tool,
          arguments: tool.endsWith("_append") ? '{"text":"First bulletin entry."}' : "{}" },
      }],
    } : { role: "assistant", content: reply?.content ?? "Unavailable." };
    modelReply(response, body, message, { id: randomUUID(), model: "fixture-mcp" });
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    if (server) await stop(server.child);
    if (worker) await stop(worker.child);
    await Promise.all([model, fixture.server].map((listener) => new Promise((resolve) => listener.close(resolve))));
    await rm(directory, { recursive: true, force: true });
  });
  worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_MODEL: "fixture-mcp", HYPERBOT_MODEL_KEY: "loopback-fixture", HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`,
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0",
  }, "Hyperbot worker listening at ");
  const runtime = new WorkerRuntime(new URL(worker.address), workerToken);
  await assert.rejects(runtime.discoverMcp({ name: "redirect", url: `http://127.0.0.1:${fixture.server.address().port}/redirect` },
    ["read"], AbortSignal.timeout(12_000)));
  assert.equal(fixture.state.redirectedRequests, 0);
  const launch = () => start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_DB: fixture.database, HYPERBOT_PROFILE: fixture.profile, HYPERBOT_PORT: "0", HYPERBOT_API_TOKEN: token,
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: worker.address,
  }, "Hyperbot API listening at ");
  server = await launch();
  let client = new HyperbotClient(server.address, token);
  const create = (input, bot = fixture.allowed) => client.createRun(bot.id, input, randomUUID());
  const wait = (id) => client.waitForRun(id, undefined, AbortSignal.timeout(25_000));
  async function pendingWrite() {
    const run = await create("Append a bulletin entry.");
    const signal = AbortSignal.timeout(8_000);
    let action;
    while (!(action = (await client.listActions(run.id))[0])) await sleep(30, undefined, { signal });
    assert.equal(action.kind, "approval");
    assert.equal(action.toolName, "mcp_bulletin_append");
    return { run, action };
  }

  const read = await wait((await create("Read the bulletin.")).id);
  assert.equal(read.output, "Notes from MCP.");
  const denied = await wait((await create("Read the bulletin.", fixture.other)).id);
  assert.equal(denied.output, "Unavailable.");
  assert.equal(fixture.state.reads, 1);

  const pending = await pendingWrite();
  assert.equal(fixture.state.writes.length, 0);
  await stop(server.child);
  server = await launch();
  client = new HyperbotClient(server.address, token);
  await client.resolveAction(pending.action.id, { decision: "approve" });
  assert.equal((await wait(pending.run.id)).output, "Bulletin updated.");
  assert.deepEqual(fixture.state.writes, ["First bulletin entry."]);

  const changed = await pendingWrite();
  fixture.state.schemaChanged = true;
  await client.resolveAction(changed.action.id, { decision: "approve" });
  assert.match((await wait(changed.run.id)).output, /tool definition changed/i);
  assert.equal(fixture.state.writes.length, 1);

  fixture.state.schemaChanged = false;
  const lost = await pendingWrite();
  fixture.state.dropWrite = true;
  await client.resolveAction(lost.action.id, { decision: "approve" });
  const interrupted = await wait(lost.run.id);
  assert.equal(interrupted.state, "interrupted");
  assert.equal(interrupted.error, "tool_outcome_unknown");
  assert.equal(fixture.state.writes.length, 2, "The ambiguous MCP write must have only one submission");
  assert.equal(fixture.state.deniedRequests, 0);
  assert(fixture.state.pages >= 8, "Agent Core should follow MCP pagination when validating tool schemas");
});

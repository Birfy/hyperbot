import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { modelReply } from "./support/openai.mjs";
import { start } from "./support/process.mjs";
import { writeProfile } from "./support/profiles.mjs";

test("Agent Core discovers authorized app tools and retains write approval and result paging", { timeout: 40_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-search-tools-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const name = "workspace_export_report";
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const tools = body.tools?.map(tool => tool.function.name) ?? [];
    const replies = body.messages.filter(message => message.role === "tool");
    const call = (name, parameters) => ({ role: "assistant", content: null, tool_calls: [{
      id: `tool-${requests.length}`, type: "function", function: { name, arguments: JSON.stringify(parameters) },
    }] });
    requests.push({ tools, replies });
    let message;
    if (!replies.length) message = call("tool_search", { query: name, limit: 1 });
    else if (replies.length === 1) message = call(name, {});
    else if (replies.length === 2) {
      const content = replies.at(-1).content;
      if (content.startsWith("{")) {
        const { result_id, next_offset } = JSON.parse(content);
        message = call("read_tool_result", { result_id, offset: next_offset });
      } else message = { role: "assistant", content: "Could not page the result." };
    } else {
      const found = replies.at(-1).content.includes("continuation sentinel");
      message = { role: "assistant", content: found ? "Read the rest of the result." : "Missing continuation." };
    }
    modelReply(response, body, message, { id: `discovery-${requests.length}`, model: "test-model" });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const extension = join(directory, "tools.mjs");
  await writeFile(extension, `
    import { toolServices } from ${JSON.stringify(new URL("../packages/core/dist/index.js", import.meta.url).href)};
    const target = "workspace_export_report";
    export default { apiVersion: 1, id: "test-tools", version: "1", plugins: [{
      id: "test-app", version: "1", contributes: [toolServices.scoped],
      activate(host) {
        host.contribute(toolServices.scoped, {
          definitions() {
            const names = [...Array.from({ length: 50 }, (_, i) => "workspace_read_field_" + i), target];
            return names.map(name => ({ binding: name, definition: { name, version: "1", description: name,
              discovery: "deferred", effect: name === target ? "write" : "read", parameters: { type: "object", properties: {}, additionalProperties: false },
            }}));
          },
          async execute() { return { content: "x".repeat(12_500) + "continuation sentinel" + "x".repeat(13_000) }; },
        });
      },
    }] };
  `);
  const profile = await writeProfile(directory, [extension]);
  const token = "tool-discovery-test-worker";
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: token, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: "test-model",
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${server.address().port}/v1`, HYPERBOT_MODEL_KEY: "loopback-fixture",
  }, "Hyperbot worker listening at ");
  const apiToken = "tool-discovery-test-api-local";
  const host = await start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_PORT: "0", HYPERBOT_API_TOKEN: apiToken, HYPERBOT_WORKER_TOKEN: token, HYPERBOT_WORKER_URL: worker.address,
    HYPERBOT_DB: join(directory, "test.sqlite"), HYPERBOT_PROFILE: profile,
  }, "Hyperbot API listening at ");
  const client = new HyperbotClient(host.address, apiToken);
  const bot = await client.createBot("Workspace Helper", "Use the authorized tool to fulfill the request.");
  const run = await client.createRun(bot.id, "Export the workspace report and check its output.", "export-report");
  let approval;
  let state;
  for (let i = 0; i < 90; i++) {
    [approval] = await client.listActions(run.id);
    state = await client.getRun(run.id);
    if (approval || ["failed", "succeeded"].includes(state.state)) break;
    await sleep(100);
  }
  if (!approval) assert.fail(JSON.stringify({ state, requests }) + worker.diagnostics() + host.diagnostics());
  assert.equal(approval?.toolName, name, worker.diagnostics() + JSON.stringify(requests.map(request => request.tools)));
  assert(requests[0].tools.includes("tool_search"));
  assert(!requests[0].tools.includes(name));
  assert(requests[1].tools.includes(name));
  assert(!requests[1].tools.includes("workspace_read_field_0"));
  const beforeApproval = [];
  for await (const event of client.executionEvents(run.id, 0, AbortSignal.timeout(5_000))) {
    beforeApproval.push(event);
    if (event.type === "run.state_changed" && event.state === "waiting_user") break;
  }
  assert.equal(beforeApproval.at(-1)?.state, "waiting_user");
  assert(beforeApproval.some(({ type }) => type === "model.call_started"));
  assert(beforeApproval.some(({ type, usage }) => type === "model.usage_reported" && usage.status === "unknown"));
  const pending = beforeApproval.find(({ type, name: toolName }) => type === "tool.state_changed" && toolName === name);
  assert.equal(pending.status, "pending");
  await client.resolveAction(approval.id, { decision: "approve" });
  const result = await client.waitForRun(run.id, undefined, AbortSignal.timeout(12_000));
  assert.equal(result.output, "Read the rest of the result.", worker.diagnostics());
  assert(requests[2].tools.includes(name), "the discovered tool should survive a host-tool resume");
  assert(!requests[2].tools.includes("workspace_read_field_0"));
  assert.equal((await Array.fromAsync(client.events(run.id))).filter(({ type }) => type === "action.required").length, 1);
  const afterApproval = await Array.fromAsync(client.executionEvents(run.id, beforeApproval.at(-1).id, AbortSignal.timeout(5_000)));
  assert.deepEqual(afterApproval.filter(({ callId }) => callId === pending.callId).map(({ status }) => status),
    ["ready", "executing", "complete"]);
  assert.equal(afterApproval.at(-1)?.state, "succeeded");
  assert.deepEqual(await Array.fromAsync(client.executionEvents(run.id)), [...beforeApproval, ...afterApproval]);
  assert(!JSON.stringify(afterApproval).includes("continuation sentinel"), "execution metadata must exclude tool output");
});

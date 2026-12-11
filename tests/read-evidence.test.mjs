import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { modelReply } from "./support/openai.mjs";
import { start } from "./support/process.mjs";
import { writeProfile } from "./support/profiles.mjs";

test("deferred reads distinguish empty and failed receipts and suggest another source", { timeout: 40_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-read-evidence-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const extension = join(directory, "read-evidence.mjs");
  const lookup = "mcp_fixture_lookup";
  const reference = "mcp_fixture_reference";
  await writeFile(extension, `
    import { toolServices } from ${JSON.stringify(new URL("../packages/core/dist/index.js", import.meta.url).href)};
    export default { apiVersion: 1, id: "fixture-reads", version: "1", plugins: [{
      id: "fixture-reader", version: "1", contributes: [toolServices.scoped],
      activate(host) {
        host.contribute(toolServices.scoped, {
          definitions() {
            return [${JSON.stringify(lookup)}, ${JSON.stringify(reference)}].map(name => ({
              binding: name,
              definition: { name, version: "1", description: name,
                discovery: "deferred", effect: "read",
                parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
            }));
          },
          async execute(tool, { query }) {
            const result = query === "broken" ? { title: "Record", summary: null, error: "Source unavailable" }
              : query === "missing" ? { total_count: 0 }
              : tool.definition.name.endsWith("_reference") ? { results: [{ title: "Reference answer" }] }
              : { query, results: [{ title: "Same record" }] };
            return { content: JSON.stringify({ result }) };
          },
        });
      },
    }] };
  `);
  const requests = [];
  const steps = [
    ["tool_search", { query: "list:all" }],
    ["tool_search", { query: `select:${lookup},${reference}` }],
    [lookup, { query: "broken" }],
    [lookup, { query: "missing" }],
    [reference, { query: "alternate" }],
    ...["first", "second", "third"].map(query => [lookup, { query }]),
  ];
  const model = createServer(async (request, response) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    const replies = body.messages.filter(message => message.role === "tool");
    requests.push(body);
    const step = steps[replies.length];
    const message = step ? { role: "assistant", content: null, tool_calls: [{
      id: `check-${replies.length}`, type: "function",
      function: { name: step[0], arguments: JSON.stringify(step[1]) },
    }] } : { role: "assistant", content: "Record: Reference answer. Coordinates: unresolved." };
    modelReply(response, body, message, { id: `receipt-${requests.length}`, model: "fixture-model" });
  });
  await new Promise(resolve => model.listen(0, "127.0.0.1", resolve));
  t.after(() => { model.closeAllConnections(); return new Promise(resolve => model.close(resolve)); });
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: "read-evidence-worker-fixture", HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: "fixture-model",
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, HYPERBOT_MODEL_KEY: "loopback-fixture",
  }, "Hyperbot worker listening at ");
  const profile = await writeProfile(directory, [extension]);
  const host = await start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_PORT: "0", HYPERBOT_API_TOKEN: "read-evidence-client-fixture", HYPERBOT_WORKER_TOKEN: "read-evidence-worker-fixture",
    HYPERBOT_WORKER_URL: worker.address, HYPERBOT_DB: join(directory, "fixture.sqlite"), HYPERBOT_PROFILE: profile,
  }, "Hyperbot API listening at ");
  const client = new HyperbotClient(host.address, "read-evidence-client-fixture");
  const bot = await client.createBot("Reader", "Help with the request.");
  const run = await client.createRun(bot.id, "Find the record and its coordinates.", "read-evidence");
  const result = await client.waitForRun(run.id, undefined, AbortSignal.timeout(15_000));
  assert.equal(result.output, "Record: Reference answer. Coordinates: unresolved.", worker.diagnostics());
  assert.equal(requests.length, 9);
  assert(!requests[0].tools.some(({ function: tool }) => tool.name === lookup));
  assert(requests[0].messages.some(message => message.role === "system" && message.content.includes("check each explicit question")));
  const lastReceipt = index => requests[index].messages.findLast(message => message.role === "tool").content;
  const reminders = index => requests[index].messages.filter(message => message.role === "user"
    && message.content.includes("Hyperbot read progress:"));
  assert.match(lastReceipt(1), /mcp_fixture_lookup/);
  assert.match(lastReceipt(1), /mcp_fixture_reference/);
  assert(!requests[1].tools.some(({ function: tool }) => tool.name === lookup), "listing names does not load their schemas");
  assert(requests[2].tools.some(({ function: tool }) => tool.name === lookup), "selection adds the schema on the next turn");
  const failed = JSON.parse(lastReceipt(3));
  assert.deepEqual(failed.result, { title: "Record", summary: null, error: "Source unavailable" });
  assert.match(failed.hyperbot_read_receipt, /read failed/);
  assert.equal(reminders(3).length, 0);
  const empty = JSON.parse(lastReceipt(4));
  assert.equal(empty.result.total_count, 0);
  assert.match(empty.hyperbot_read_receipt, /empty result/);
  assert.equal(reminders(4).length, 1);
  assert.match(reminders(4)[0].content, /switch to a different tool or source/);
  assert.deepEqual(JSON.parse(lastReceipt(5)), { result: { results: [{ title: "Reference answer" }] } });
  assert.equal(reminders(5).length, 1, "new evidence should reset the chain");
  assert.equal(reminders(7).length, 1, "one repeated result is below the reminder threshold");
  assert.equal(reminders(8).length, 2, "query echoes should not disguise identical result rows");
});

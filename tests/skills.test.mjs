import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WorkerRuntime } from "../packages/agent-core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { modelReply } from "./support/openai.mjs";
import { start, stop } from "./support/process.mjs";
import { skillFixture } from "./support/skills.mjs";

test("native Skills reach authorized PersistentAgent runs and stay outside other Bot or group contexts", { timeout: 45_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-skills-"));
  const marker = `FORMAT-${randomBytes(6).toString("hex")}`;
  const { allowed, other, database, profile } = await skillFixture(directory, marker, 11);
  const token = randomBytes(32).toString("hex");
  const workerToken = randomBytes(32).toString("hex");
  const seen = [];
  const model = createServer(async (request, response) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    const skill = body.tools?.find(({ function: tool }) => tool.name === "read_skill");
    const reply = body.messages.findLast(({ role }) => role === "tool");
    seen.push({ skill, body, reply });
    let message = { role: "assistant", content: "Unavailable." };
    if (reply?.content.includes(marker)) {
      message.content = marker;
    } else if (skill && !reply) {
      message = { role: "assistant", content: null, tool_calls: [{
        id: "read-report-skill", type: "function", function: { name: "read_skill", arguments: '{"name":"status-report"}' },
      }] };
    } else if (skill && reply?.content.includes("references/format.txt")) {
      message = { role: "assistant", content: null, tool_calls: [{
        id: "read-report-format", type: "function", function: { name: "read_skill",
          arguments: '{"name":"status-report","path":"references/format.txt"}' },
      }] };
    }
    modelReply(response, body, message, { id: randomUUID(), model: "test-skills" });
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  let worker, server;
  t.after(async () => {
    if (server) await stop(server.child);
    if (worker) await stop(worker.child);
    await new Promise((resolve) => model.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_MODEL: "test-skills", HYPERBOT_MODEL_KEY: "loopback-fixture",
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`,
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0",
  }, "Hyperbot worker listening at ");
  const runtime = new WorkerRuntime(new URL(worker.address), workerToken);
  const hits = await runtime.discoverSkills("report-987", Array.from({ length: 1000 }, (_, i) =>
    ({ name: `report-${i}`, description: `Prepare document ${i}` })), AbortSignal.timeout(8_000));
  assert.equal(hits[0], "report-987");
  assert(hits.length <= 5);
  await assert.rejects(runtime.loadSkill("not-status-report", "---\nname: status-report\ndescription: Report\n---\nScope.", AbortSignal.timeout(5_000)));
  await assert.rejects(runtime.loadSkill("status-report", "---\nname: status-report\ndescription: Report\n---\nScope.", AbortSignal.timeout(5_000),
    [{ path: "references/../outside", content: "Out of scope" }]));
  await assert.rejects(runtime.loadSkill("status-report", "---\nname: status-report\ndescription: Report\n---\nScope.", AbortSignal.timeout(5_000),
    [{ path: "references/Guide.txt", content: "First" }, { path: "references/guide.txt", content: "Second" }]));
  const launch = () => start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_DB: database, HYPERBOT_PROFILE: profile, HYPERBOT_PORT: "0", HYPERBOT_API_TOKEN: token,
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: worker.address,
  }, "Hyperbot API listening at ");
  server = await launch();
  const client = new HyperbotClient(server.address, token);
  const wait = (id) => client.waitForRun(id, undefined, AbortSignal.timeout(15_000));
  const conversation = await client.createConversation(allowed.id);
  const before = seen.length;
  const granted = await wait((await client.sendMessage(conversation.id, "Give me a status report.", randomUUID())).id);
  assert.equal(granted.state, "succeeded", granted.error);
  assert.equal(granted.output?.trim(), marker);
  assert(!JSON.stringify(seen[before].body).includes(marker), "skill content stays out of the initial model request");
  assert.deepEqual(seen[before].skill.function.parameters.properties.name.enum, ["status-report"]);
  assert(seen[before].skill.function.parameters.properties.path);
  const root = seen.slice(before).find(({ reply }) => reply?.content.includes("Read an attached Skill resource"));
  assert(root?.reply.content.includes("references/format.txt"));
  assert(root.reply.content.includes("references/part-11.txt"));
  assert(!root.reply.content.includes(marker));
  assert(seen.slice(before).some(({ reply }) => reply?.content.includes(marker)));

  const accessCheck = seen.length;
  const ungranted = await wait((await client.createRun(other.id, "Give me a status report.", randomUUID())).id);
  assert.equal(ungranted.output?.trim(), "Unavailable.");
  const group = await client.createGroup("Reports room");
  await client.addGroupMember(group.id, "bot", allowed.id);
  const dispatched = await client.postGroupMessage(group.id, { input: "Give me a status report.", mentionedBotIds: [allowed.id] }, randomUUID());
  assert.equal(dispatched.runs.length, 1);
  assert.equal((await wait(dispatched.runs[0].id)).output?.trim(), "Unavailable.");
  assert(seen.slice(accessCheck).every(({ skill, body }) => !skill && !JSON.stringify(body).includes(marker)));
  await stop(server.child);
});

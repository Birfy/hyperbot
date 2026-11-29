import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { modelReply, startModelStream } from "./support/openai.mjs";
import { start } from "./support/process.mjs";

test("Agent Core previews arrive before the model finishes and replay from the SDK cursor", { timeout: 35_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-stream-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const release = Promise.withResolvers();
  const model = createServer(async (request, response) => {
    const buffers = [];
    for await (const buffer of request) buffers.push(buffer);
    const body = JSON.parse(Buffer.concat(buffers));
    if (!body.stream) {
      modelReply(response, body, { role: "assistant", content: '{"decision":"respond","effort":"quick","reason":"fixture"}' },
        { id: "stream-participation", model: "stream-fixture" });
      return;
    }
    const stream = startModelStream(response, { id: "live-stream", model: "stream-fixture" });
    stream.write({ reasoning_content: "private reasoning" });
    stream.write({ content: "First part🌲" });
    await release.promise;
    stream.write({ content: ", second part." });
    stream.finish();
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    release.resolve();
    return new Promise((resolve) => model.close(resolve));
  });

  const workerToken = "stream-test-worker-token";
  const apiToken = "stream-test-owner-token-local";
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_PORT: "0", HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_MODEL: "stream-fixture",
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, HYPERBOT_MODEL_KEY: "loopback-fixture",
  }, "Hyperbot worker listening at ");
  const server = await start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_PORT: "0", HYPERBOT_API_TOKEN: apiToken, HYPERBOT_WORKER_TOKEN: workerToken,
    HYPERBOT_WORKER_URL: worker.address, HYPERBOT_DB: join(directory, "hyperbot.sqlite"), HYPERBOT_PERSISTENT_AGENT: undefined,
  }, "Hyperbot API listening at ");
  const client = new HyperbotClient(server.address, apiToken);
  const bot = await client.createBot("Bot", "Follow the prompt.");
  const group = await client.createGroup("Live group");
  await client.addGroupMember(group.id, "bot", bot.id);
  const { runs: [run] } = await client.postGroupMessage(group.id, { input: "Stream a reply", mentionedBotIds: [bot.id] }, randomUUID());

  let first;
  const signal = AbortSignal.timeout(15_000);
  try {
    for await (const event of client.events(run.id, 0, signal)) {
      if (event.type !== "run.output_changed") continue;
      first = event;
      break;
    }
    assert.deepEqual(first?.change, { revision: 1, delta: "First part🌲" });
    const snapshot = await client.getRun(run.id);
    assert.equal(snapshot.state, "running");
    assert.equal(snapshot.output, null);
    assert.equal(snapshot.outputPreview, first.change.delta);
    assert.equal(snapshot.outputRevision, 1);
    const groupPage = await client.groupChat(group.id);
    assert.equal(groupPage.runs[0].run.outputPreview, first.change.delta);
    assert.equal(groupPage.messages.length, 1);
  } finally {
    release.resolve();
  }

  const replay = await Array.fromAsync(client.events(run.id, first.id, signal));
  assert.deepEqual(replay.filter(({ type }) => type === "run.output_changed").map(({ change }) => change), [
    { revision: 2, delta: ", second part." }, { revision: 3, delta: null },
  ]);
  assert.equal(replay.at(-1)?.state, "succeeded");
  const completed = await client.getRun(run.id);
  assert.equal(completed.output, "First part🌲, second part.");
  assert.equal(completed.outputPreview, null);
  assert.equal(completed.outputRevision, 3);
  const committed = (await client.listGroupMessages(group.id)).filter(({ authorKind }) => authorKind === "bot");
  assert.deepEqual(committed.map(({ text }) => text), [completed.output]);

  const groupChanges = [];
  for await (const event of client.groupEvents(group.id, 0, signal)) {
    if (event.type === "group.run.output_changed") groupChanges.push(event.change);
    if (event.type === "group.message.created" && event.message.authorKind === "bot") break;
  }
  assert.deepEqual(groupChanges, [first.change, ...replay.filter(({ type }) => type === "run.output_changed").map(({ change }) => change)]);
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { modelReply } from "./support/openai.mjs";
import { start, stop } from "./support/process.mjs";
import { steeringFixture } from "./support/steering.mjs";
import { writeProfile } from "./support/profiles.mjs";

test("PersistentAgent steers the current attempt without replaying a stale tool plan", { timeout: 55_000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-steering-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const { allowed, excluded, database, profile } = await steeringFixture(folder, { enabledTools: ["ask_user", "save_text_artifact"] });
  const modelStarted = Promise.withResolvers();
  const respond = Promise.withResolvers();
  const vanillaStarted = Promise.withResolvers();
  const respondVanilla = Promise.withResolvers();
  const beforeDelivery = Promise.withResolvers();
  const releaseDelivery = Promise.withResolvers();
  const deliveryStarted = Promise.withResolvers();
  const releaseUnconfirmed = Promise.withResolvers();
  const calls = [];
  const model = createServer(async (request, response) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    const users = body.messages.flatMap(({ role, content }) => role === "user" && typeof content === "string" ? [content] : []);
    const has = (text) => users.some((content) => content.includes(text));
    const tool = (id, name, args) => ({ role: "assistant", content: null,
      tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
    calls.push(body.messages);
    let message = { role: "assistant", content: "Original reply." };
    if (has("Hold the model before saving")) {
      if (has("No file. Use the revised reply.")) message.content = "Revised reply.";
      else {
        modelStarted.resolve();
        await respond.promise;
        message = tool("stale_save", "save_text_artifact", { name: "stale.txt", text: "old", format: "text" });
      }
    } else if (has("Pause for an answer")) {
      const answer = body.messages.find(({ tool_call_id }) => tool_call_id === "ask_format");
      if (!answer) message = tool("ask_format", "ask_user", { question: "Which format?" });
      else if (has("Keep the update after restart.")) message.content = "Steering persisted.";
    } else if (has("Hold through unconfirmed delivery")) {
      if (has("The provider may see this.")) {
        deliveryStarted.resolve();
        await releaseUnconfirmed.promise;
      } else {
        beforeDelivery.resolve();
        await releaseDelivery.promise;
      }
    } else if (has("Run outside the grant")) {
      vanillaStarted.resolve();
      await respondVanilla.promise;
    }
    modelReply(response, body, message, { id: randomUUID(), model: "steering-fixture" });
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  t.after(async () => {
    respond.resolve();
    respondVanilla.resolve();
    releaseDelivery.resolve();
    releaseUnconfirmed.resolve();
    model.closeAllConnections();
    await new Promise((resolve) => model.close(resolve));
  });
  const ownerToken = "steering-ci-owner-token-local";
  const workerToken = "steering-ci-worker-token-local";
  async function launch(configuredProfile = profile) {
    const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
      HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: "steering-fixture", HYPERBOT_MODEL_KEY: "fixture",
      HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`,
    }, "Hyperbot worker listening at ");
    const server = await start(t, process.execPath, "apps/server/dist/main.js", {
      HYPERBOT_PORT: "0", HYPERBOT_DB: database, HYPERBOT_WORKER_URL: worker.address,
      HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_API_TOKEN: ownerToken, HYPERBOT_PROFILE: configuredProfile,
    }, "Hyperbot API listening at ");
    return { client: new HyperbotClient(server.address, ownerToken), server, worker };
  }
  const finished = (client, run) => client.waitForRun(run.id, undefined, AbortSignal.timeout(10_000));
  let { client, server, worker } = await launch();
  assert((await client.capabilities()).features.includes("run-steering"));
  const app = await client.createApplication("Secondary app", ["bots"]);
  const owner = await client.currentUser();
  const anotherApp = new HyperbotClient(server.address, await client.issueAppCredential(app.id, owner.id));
  const current = await client.createRun(allowed.id, "Hold the model before saving", randomUUID());
  await modelStarted.promise;
  const note = "No file. Use the revised reply.";
  assert.equal((await client.runSummary(current.id)).canSteer, true);
  await assert.rejects(anotherApp.steerRun(current.id, note, "other-scope", 0), { status: 404 });
  await assert.rejects(client.steerRun(current.id, note, "wrong-attempt", 1), { status: 409, code: "run_attempt_changed" });
  const receipt = await client.steerRun(current.id, note, "original", 0);
  assert.equal(receipt.status, "pending");
  assert.deepEqual(await client.steerRun(current.id, note, "original", 0), receipt);
  await assert.rejects(client.steerRun(current.id, "Different update", "original", 0), { status: 409, code: "idempotency_conflict" });
  respond.resolve();
  assert.equal((await finished(client, current)).output, "Revised reply.", worker.diagnostics());
  assert.deepEqual(await client.listArtifacts(current.id), []);
  assert.deepEqual(await client.listActions(current.id), []);
  assert(!(await Array.fromAsync(client.events(current.id))).some(({ type }) => type === "action.required"));
  const [seen] = await client.runSteering(current.id);
  assert.equal(seen.id, receipt.id);
  assert.equal(seen.status, "received");
  assert.deepEqual(await client.steerRun(current.id, note, "original", 0), seen);
  await assert.rejects(client.steerRun(current.id, note, "after-completion", 0), { status: 409, code: "steering_unavailable" });

  const other = await client.createRun(excluded.id, "Run outside the grant", randomUUID());
  await vanillaStarted.promise;
  await assert.rejects(client.steerRun(other.id, note, "bot-outside-grant", 0), { status: 409, code: "steering_unavailable" });
  respondVanilla.resolve();
  assert.equal((await finished(client, other)).output, "Original reply.");

  async function pause() {
    const run = await client.createRun(allowed.id, "Pause for an answer", randomUUID());
    const signal = AbortSignal.timeout(8_000);
    let action;
    while (!(action = (await client.listActions(run.id))[0])) await sleep(30, undefined, { signal });
    return { run, action };
  }
  const { run: waiting, action } = await pause();
  const pending = await client.steerRun(waiting.id, "Keep the update after restart.", "pending", 0);
  assert.equal(pending.status, "pending");
  assert.equal((await client.getRun(waiting.id)).state, "waiting_user");
  assert.equal((await client.listActions(waiting.id))[0].id, action.id);
  await stop(server.child);
  await stop(worker.child);
  ({ client, server, worker } = await launch());
  assert.deepEqual(await client.runSteering(waiting.id, 0), [pending]);
  await client.resolveAction(action.id, { decision: "answer", text: "Plain text" });
  assert.equal((await finished(client, waiting)).output, "Steering persisted.", worker.diagnostics());
  assert.equal((await client.runSteering(waiting.id))[0].status, "received");
  const after = calls.at(-1);
  assert(after.some(({ role, content }) => role === "tool" && content.includes("Plain text")));
  assert.equal(after.filter(({ role, content }) => role === "user" && content.includes(pending.id)).length, 1);

  const { run: cancelled } = await pause();
  await client.steerRun(cancelled.id, note, "cancelled", 0);
  await client.cancelRun(cancelled.id);
  assert.equal((await client.runSteering(cancelled.id))[0].status, "not_received");

  const unconfirmed = await client.createRun(allowed.id, "Hold through unconfirmed delivery", randomUUID());
  await beforeDelivery.promise;
  await client.steerRun(unconfirmed.id, "The provider may see this.", "unconfirmed", 0);
  releaseDelivery.resolve();
  await deliveryStarted.promise;
  await client.cancelRun(unconfirmed.id);
  releaseUnconfirmed.resolve();
  assert.equal((await client.runSteering(unconfirmed.id))[0].status, "unconfirmed");

  const { run: disabled } = await pause();
  await client.steerRun(disabled.id, note, "disabled", 0);
  const beforeRestart = calls.length;
  await stop(server.child);
  await stop(worker.child);
  ({ client, server, worker } = await launch(await writeProfile(folder, [], ["run-steering"])));
  assert(!(await client.capabilities()).features.includes("run-steering"));
  assert.deepEqual(await client.listActions(disabled.id), []);
  const interrupted = await finished(client, disabled);
  assert.deepEqual([interrupted.state, interrupted.error], ["interrupted", "steering_unavailable"]);
  assert.equal(calls.length, beforeRestart);
});

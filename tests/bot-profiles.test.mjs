import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { writeProfile } from "./support/profiles.mjs";
import { openPersonalBot } from "../examples/personal-profile.mjs";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { modelReply } from "./support/openai.mjs";
import { start, stop } from "./support/process.mjs";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNwN1/1HwAEGQIobSx3vgAAAABJRU5ErkJggg==";

test("HX-56 concurrent Bot profile edits keep the computer and frozen models across a Worker restart", { timeout: 45_000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-profiles-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const model = createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data:
        ["profile-fixture", "explicit-chat", "replacement-default", "excluded-model"].map((id) => ({ id, privateData: "internal" })) }));
      return;
    }
    const parts = [];
    for await (const part of request) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts));
    const system = body.messages.find(({ role }) => role === "system")?.content;
    const user = body.messages.findLast(({ role }) => role === "user")?.content;
    const input = user?.startsWith("{") ? JSON.parse(user).current_request : user;
    const answered = body.messages.some(({ tool_call_id }) => tool_call_id === "profile-question");
    const profile = system?.includes("Updated instruction.") ? "Updated profile" : "Original profile";
    let message = { role: "assistant", content: `${profile} via ${body.model}` };
    if (input === "Pause this profile task" && !answered) message = {
      role: "assistant", content: null, tool_calls: [{ id: "profile-question", type: "function",
        function: { name: "ask_user", arguments: JSON.stringify({ question: "Which format?", options: ["Short", "Long"] }) } }],
    };
    modelReply(response, body, message, { id: randomUUID(), model: body.model,
      usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } });
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => model.close(resolve)));
  const token = "profile-api-test-token-local";
  const workerToken = "profile-worker-test-token-local";
  const openWorker = (defaultModel = "profile-fixture") => start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: defaultModel,
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, HYPERBOT_MODEL_KEY: "loopback-fixture",
  }, "Hyperbot worker listening at ");
  let worker = await openWorker();
  const database = join(folder, "hyperbot.sqlite");
  const extension = join(folder, "catalog.mjs");
  await writeFile(extension, `export default { apiVersion: 1, id: "fixture-catalog", version: "1",
    plugins: [{ id: "agent-models", version: "1", requires: [{ id: "native-model-catalog" }], provides: [{ id: "model-catalog" }],
      activate(host) {
        const native = host.require({ id: "native-model-catalog" });
        host.provide({ id: "model-catalog" }, { async list(signal) {
          const result = await native.list(signal);
          return { ...result, models: result.models.filter(({ id }) => id !== "excluded-model") };
        } });
      } }],
  };`);
  const openHost = async () => start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_PORT: "0", HYPERBOT_API_TOKEN: token, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: worker.address,
    HYPERBOT_DB: database, HYPERBOT_PROFILE: await writeProfile(folder, [extension]),
  }, "Hyperbot API listening at ");
  let host = await openHost();
  let client = new HyperbotClient(host.address, token);
  const { botTools } = await client.capabilities();
  assert(botTools.includes("ask_user"));
  const idempotencyKey = randomUUID();
  await assert.rejects(client.createBot("Invalid preset", "Do not create.", { enabledTools: ["ask_user", "missing"] }),
    { status: 400, code: "invalid_bot_tools" });
  const fault = new DatabaseSync(database);
  try {
    fault.exec(`CREATE TRIGGER fail_initial_tool BEFORE INSERT ON bot_tools WHEN NEW.name = 'save_text_artifact'
      BEGIN SELECT RAISE(ABORT, 'fixture storage failure'); END`);
    await assert.rejects(client.createBot("Scout", "Original instruction.", { idempotencyKey, enabledTools: ["ask_user", "save_text_artifact"] }),
      { status: 500 });
    assert.deepEqual(await client.listBots(), []);
    for (const table of ["bot_tools", "bot_computers", "bot_profile_revisions", "bot_creation_requests"]) {
      assert.equal(fault.prepare(`SELECT count(*) AS total FROM ${table}`).get().total, 0, table);
    }
  } finally {
    fault.exec("DROP TRIGGER IF EXISTS fail_initial_tool");
    fault.close();
  }
  const create = () => client.createBot("Scout", "Original instruction.", { idempotencyKey, enabledTools: ["ask_user"] });
  const [bot, replay] = await Promise.all([create(), create()]);
  assert.deepEqual(replay, bot);
  assert.deepEqual(await client.listBots(), [bot]);
  await assert.rejects(client.createBot("Scout", "Changed creation request.", { idempotencyKey, enabledTools: ["ask_user"] }),
    { status: 409, code: "idempotency_conflict" });
  await assert.rejects(client.createBot("Scout", "Invalid request key.", { idempotencyKey: "spaces are invalid" }),
    { status: 400, code: "invalid_idempotency_key" });
  assert.equal(bot.profileVersion, 1);
  assert.deepEqual(await client.listModels(), { defaultModelId: "profile-fixture", models: [
    { id: "profile-fixture", acceptsImages: true }, { id: "explicit-chat", acceptsImages: false },
    { id: "replacement-default", acceptsImages: false },
  ] });
  await assert.rejects(client.updateBot(bot.id, { modelId: "excluded-model" }), { status: 400, code: "invalid_bot_model" });
  const selected = await client.updateBot(bot.id, { modelId: "explicit-chat", expectedVersion: 1 });
  assert.equal(selected.modelId, "explicit-chat");
  const computer = await client.botComputer(bot.id);
  const conversation = await client.createConversation(bot.id);
  const group = await client.createGroup("Profile group");
  const member = await client.createUser("Member");
  const outsider = await client.createUser("Outsider");
  const application = await client.createApplication("Profile clients", ["bots", "groups"]);
  const memberCredential = await client.issueAppCredential(application.id, member.id);
  const outsiderCredential = await client.issueAppCredential(application.id, outsider.id);
  const newPersonalClient = new HyperbotClient(host.address, memberCredential);
  const readPersonalBots = newPersonalClient.listBots.bind(newPersonalClient);
  const bothReadEmpty = Promise.withResolvers();
  let listings = 0;
  const listing = t.mock.method(newPersonalClient, "listBots", async () => {
    const bots = await readPersonalBots();
    if (++listings === 2) bothReadEmpty.resolve();
    await bothReadEmpty.promise;
    assert.deepEqual(bots, []);
    return bots;
  });
  const [firstPersonal, secondPersonal] = await Promise.all([openPersonalBot(newPersonalClient), openPersonalBot(newPersonalClient)]);
  listing.mock.restore();
  assert.deepEqual(secondPersonal, firstPersonal);
  assert.deepEqual(await readPersonalBots(), [firstPersonal]);
  const scoped = new HyperbotClient(host.address, await client.issueAppCredential(application.id, (await client.currentUser()).id));
  const scopedBot = await scoped.createBot("App Bot", "Created by the application.", { idempotencyKey });
  assert.notEqual(scopedBot.id, bot.id);
  const anotherOwner = new HyperbotClient(host.address, outsiderCredential);
  assert.notEqual((await anotherOwner.createBot("My Bot", "Created by a different owner.", { idempotencyKey })).id, scopedBot.id);
  await client.addGroupMember(group.id, "bot", bot.id);
  await client.addGroupMember(group.id, "user", member.id);
  const send = (text) => client.sendMessage(conversation.id, text, randomUUID());
  const paused = await send("Pause this profile task");
  async function waitForQuestion(run) {
    const deadline = AbortSignal.timeout(10_000);
    for (;;) {
      const [action] = await client.listActions(run.id);
      if (action) return action;
      const current = await client.getRun(run.id);
      assert.ok(["queued", "running", "waiting_user"].includes(current.state), `${current.error}\n${worker.diagnostics()}`);
      await sleep(30, undefined, { signal: deadline });
    }
  }
  const action = await waitForQuestion(paused);
  const inheritedBot = await client.createBot("Inherited", "Original instruction.", { enabledTools: ["ask_user"] });
  const inherited = await client.createRun(inheritedBot.id, "Pause this profile task", randomUUID());
  const inheritedAction = await waitForQuestion(inherited);
  const queued = await send("Original queued task");
  assert.equal((await client.getRun(queued.id)).state, "queued");
  await assert.rejects(client.updateBot(bot.id, { avatar: "not-a-png" }), { status: 400 });
  const corrupt = Buffer.from(png, "base64");
  corrupt[48] ^= 1;
  await assert.rejects(client.updateBot(bot.id, { avatar: corrupt.toString("base64") }), { status: 400 });
  assert.equal((await scoped.getBot(bot.id)).profileVersion, selected.profileVersion);
  const instructions = ["Updated instruction. First workbench.", "Updated instruction. Second workbench."];
  const edits = await Promise.allSettled([client, scoped].map((sdk, index) => sdk.updateBot(bot.id, {
    name: "Field Scout", instructions: instructions[index], avatar: png, modelId: null, expectedVersion: selected.profileVersion,
  })));
  const winningIndex = edits.findIndex(({ status }) => status === "fulfilled");
  const stale = edits.find(({ status }) => status === "rejected");
  assert(winningIndex >= 0 && stale);
  assert.equal(stale.reason.status, 409);
  const edited = edits[winningIndex].value;
  assert.equal(edited.instructions, instructions[winningIndex]);
  assert.deepEqual(await scoped.getBot(bot.id), edited);
  assert.equal(edited.profileVersion, 3);
  assert.equal(edited.modelId, undefined);
  assert.equal(edited.hasAvatar, true);
  await assert.rejects(client.updateBot(bot.id, { name: "Outdated name", expectedVersion: 1 }), { status: 409 });
  const fresh = await send("New queued task");
  assert.deepEqual([paused, queued, fresh].map(({ botProfileVersion }) => botProfileVersion), [2, 2, 3]);

  await stop(host.child);
  await stop(worker.child);
  worker = await openWorker("replacement-default");
  host = await openHost();
  client = new HyperbotClient(host.address, token);
  const peer = new HyperbotClient(host.address, memberCredential);
  const outside = new HyperbotClient(host.address, outsiderCredential);
  assert.deepEqual(await client.getBot(bot.id), edited);
  assert.deepEqual(await create(), edited);
  assert.equal((await client.botComputer(bot.id)).id, computer.id);
  assert.deepEqual((await client.listBotTools(bot.id)).filter(({ enabled }) => enabled).map(({ name }) => name), ["ask_user"]);
  assert.deepEqual(await client.listConversations(bot.id), [conversation]);
  await assert.rejects(peer.getBot(bot.id), { status: 404 });
  await assert.rejects(peer.updateBot(bot.id, { name: "Another owner" }), { status: 404 });
  await assert.rejects(peer.updateBot(bot.id, { modelId: "explicit-chat" }), { status: 404 });
  await assert.rejects(peer.botAvatar(bot.id), { status: 404 });
  await assert.rejects(outside.botAvatar(bot.id, group.id), { status: 404 });
  assert.equal((await peer.listGroupMembers(group.id)).find(({ id }) => id === bot.id).hasAvatar, true);
  const image = await peer.botAvatar(bot.id, group.id);
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), Buffer.from(png, "base64"));

  await client.resolveAction(action.id, { decision: "answer", text: "Short" });
  await client.resolveAction(inheritedAction.id, { decision: "answer", text: "Short" });
  const finish = async (run) => client.waitForRun(run.id, undefined, AbortSignal.timeout(10_000)).catch(async (error) => {
    const current = await client.getRun(run.id);
    throw new Error(`${run.input} remained ${current.state}\n${worker.diagnostics()}\n${host.diagnostics()}`, { cause: error });
  });
  for (const [run, expected, modelId] of [[inherited, "Original profile", "profile-fixture"], [paused, "Original profile", "explicit-chat"],
    [queued, "Original profile", "explicit-chat"], [fresh, "Updated profile", "replacement-default"]]) {
    const completed = await finish(run);
    assert.equal(completed.state, "succeeded", worker.diagnostics());
    assert.equal(completed.output, `${expected} via ${modelId}`);
    assert.equal((await client.runContext(run.id)).model.id, modelId);
    const usage = await client.runUsage(run.id);
    assert(usage.totals.calls > 0);
  }
  const dispatch = await peer.postGroupMessage(group.id, { input: "Group profile task", mentionedBotIds: [bot.id] }, randomUUID());
  assert.equal((await finish(dispatch.runs[0])).output, "Updated profile via replacement-default");
  assert.equal((await client.groupChat(group.id)).messages.find(({ authorId }) => authorId === bot.id)?.authorName, "Field Scout");
  await client.updateBot(bot.id, { avatar: null, expectedVersion: edited.profileVersion });
  await assert.rejects(peer.botAvatar(bot.id, group.id), { status: 404 });
});

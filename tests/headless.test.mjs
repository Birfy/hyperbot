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

  const alice = await reopened.createUser("Alice");
  const bob = await reopened.createUser("Bob");
  const chat = await reopened.createApplication("Chat client", ["groups", "bots"]);
  const taskDesk = await reopened.createApplication("Task desk", ["groups"]);
  const aliceChat = new HyperbotClient(restarted.address, await reopened.issueAppCredential(chat.id, alice.id));
  const aliceDesk = new HyperbotClient(restarted.address, await reopened.issueAppCredential(taskDesk.id, alice.id));
  const bobDesk = new HyperbotClient(restarted.address, await reopened.issueAppCredential(taskDesk.id, bob.id));
  await assert.rejects(aliceChat.createUser("unauthorized"), { status: 403 });
  await assert.rejects(aliceDesk.createBot("unauthorized", "only group scope"), { status: 403 });
  assert.deepEqual(await aliceChat.listBots(), []);
  await assert.rejects(aliceChat.listRuns(conversation.id), { status: 404 });

  const researcher = await aliceChat.createBot("Researcher", "Collect facts.");
  const editor = await aliceChat.createBot("Editor", "Write the final result.");
  await aliceChat.addMemory(researcher.id, "apples private note");
  await aliceChat.addMemory(editor.id, "apples private editor note");
  const group = await aliceChat.createGroup("Daily Report");
  await aliceChat.addGroupMember(group.id, "bot", researcher.id);
  await aliceChat.addGroupMember(group.id, "bot", editor.id);
  await assert.rejects(aliceChat.addGroupMember(group.id, "bot", a.id), { status: 404 });
  await assert.rejects(bobDesk.listGroupMessages(group.id), { status: 404 });
  await aliceChat.addGroupMember(group.id, "user", bob.id);
  assert.deepEqual((await bobDesk.listGroupMembers(group.id)).map(({ name }) => name),
    ["Alice", "Researcher", "Editor", "Bob"]);
  await assert.rejects(bobDesk.removeGroupMember(group.id, "bot", researcher.id), { status: 404 });

  const messageOnly = await bobDesk.postGroupMessage(group.id, { input: "Start with today's public numbers" }, randomUUID());
  assert.deepEqual(messageOnly.runs, []);
  assert.equal(messageOnly.message.authorName, "Bob");
  await assert.rejects(aliceDesk.postGroupMessage(group.id, { input: "invalid", mentionedBotIds: [a.id] }, randomUUID()),
    { status: 404 });
  const beforeHandoff = upstreamRequests.length;
  const submission = { input: "Research apples and hand off a final report", mentionedBotIds: [researcher.id], handoffBotId: editor.id };
  const groupKey = randomUUID();
  const original = await aliceChat.postGroupMessage(group.id, submission, groupKey);
  const retry = await aliceDesk.postGroupMessage(group.id, submission, groupKey);
  const root = original.runs[0];
  assert.equal(original.message.id, retry.message.id);
  assert.equal(root.id, retry.runs[0].id);
  await assert.rejects(aliceDesk.postGroupMessage(group.id, { ...submission, handoffBotId: undefined }, groupKey), { status: 409 });
  const handoffStates = [];
  const completed = await bobDesk.waitForRun(root.id, ({ state }) => handoffStates.push(state), AbortSignal.timeout(20_000));
  assert.deepEqual(handoffStates, ["queued", "running", "waiting_child", "succeeded"]);
  assert.equal(completed.output, `reply-${beforeHandoff + 2}`);
  const child = await aliceDesk.getRun(completed.childRunId);
  assert.equal(child.parentRunId, root.id);
  assert.equal(child.botId, editor.id);
  assert.equal(upstreamRequests.length, beforeHandoff + 2);
  const researchContext = JSON.parse(upstreamRequests[beforeHandoff].messages.at(-1).content);
  const editorContext = JSON.parse(upstreamRequests[beforeHandoff + 1].messages.at(-1).content);
  assert.deepEqual(researchContext.group_history, [
    { authorKind: "user", authorName: "Bob", text: "Start with today's public numbers" },
  ]);
  assert.deepEqual(researchContext.bot_notes, []);
  assert.deepEqual(editorContext.bot_notes, []);
  assert.deepEqual(editorContext.handoff, { fromBotId: researcher.id, output: `reply-${beforeHandoff + 1}` });
  assert.equal(editorContext.group_history, undefined);
  const afterHandoff = await aliceDesk.listGroupMessages(group.id, messageOnly.message.id);
  assert.deepEqual(afterHandoff.map(({ authorName, runId }) => [authorName, runId]), [["Alice", null], ["Editor", child.id]]);
  const groupEvents = [];
  for await (const event of bobDesk.groupEvents(group.id, 0, AbortSignal.timeout(5_000))) {
    groupEvents.push(event);
    if (event.type === "group.message.created" && event.message.runId === child.id) break;
  }
  assert.deepEqual(groupEvents.filter((event) => event.type === "group.run.state_changed" && event.run.id === root.id)
    .map(({ run }) => run.state), ["queued", "running", "waiting_child", "succeeded"]);
  const resumed = [];
  for await (const event of bobDesk.groupEvents(group.id, groupEvents[0].id, AbortSignal.timeout(5_000))) {
    resumed.push(event);
    if (event.id === groupEvents.at(-1).id) break;
  }
  assert.deepEqual(resumed, groupEvents.slice(1));

  const multi = await bobDesk.postGroupMessage(group.id,
    { input: "Two independent replies", mentionedBotIds: [researcher.id, researcher.id, editor.id] }, randomUUID());
  assert.equal(multi.runs.length, 2);
  for (const run of multi.runs) {
    assert.equal((await bobDesk.waitForRun(run.id, undefined, AbortSignal.timeout(10_000))).state, "succeeded");
  }
  assert.deepEqual(new Set((await aliceDesk.listGroupMessages(group.id, multi.message.id)).map(({ authorId }) => authorId)),
    new Set([researcher.id, editor.id]));
  await aliceChat.removeGroupMember(group.id, "user", bob.id);
  await assert.rejects(bobDesk.getRun(root.id), { status: 404 });
  await assert.rejects(Array.fromAsync(bobDesk.events(root.id)), { status: 404 });
  await reopened.disableApplication(chat.id);
  await assert.rejects(aliceChat.listGroups(), { status: 401 });
  assert.equal((await aliceDesk.getRun(root.id)).output, completed.output);
});

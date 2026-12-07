import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { writeProfile } from "./support/profiles.mjs";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { revertBotSessions } from "./support/legacy-db.mjs";
import { modelReply, startModelStream } from "./support/openai.mjs";
import { start, stop } from "./support/process.mjs";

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
  const pauseReplyDropped = Promise.withResolvers();
  const pauseReplyHeld = Promise.withResolvers();
  const releasePausedReply = Promise.withResolvers();
  const modelDisconnected = Promise.withResolvers();
  const requests = [];
  const modelPath = "/v2/infer/fixture-service/v1";
  const modelName = "deepseek-v4-flash";
  const model = await listen(t, createServer(async (request, response) => {
    if (request.url !== `${modelPath}/chat/completions`) {
      response.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    if (body.messages.some(({ role, content }) => role === "system"
      && typeof content === "string" && content.startsWith("Write a brief opening line"))) {
      modelReply(response, body, { role: "assistant", content: "" }, { id: "persistent-opening", model: modelName });
      return;
    }
    requests.push(body);
    const user = body.messages.findLast(({ role }) => role === "user")?.content;
    if (typeof user === "string" && user.includes("Recover paused artifact")
        && !body.messages.some(({ role }) => role === "tool")) {
      modelReply(response, body, { role: "assistant", content: null, tool_calls: [{
        id: "save_recovered_artifact", type: "function", function: { name: "save_text_artifact",
          arguments: JSON.stringify({ name: "recovered.md", text: "# Recovered\n", format: "markdown" }) },
      }] }, { id: `pause-${requests.length}`, model: modelName });
      return;
    }
    const stream = startModelStream(response, { id: `persistent-${requests.length}`, model: modelName });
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
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: modelName,
    HYPERBOT_MODEL_URL: `${model}${modelPath}`, HYPERBOT_MODEL_KEY: "loopback-fixture",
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
      if (parsed?.input === "Recover paused artifact after lost reply") {
        await upstream.arrayBuffer();
        response.destroy();
        pauseReplyDropped.resolve();
        return;
      }
      if (parsed?.input === "Recover paused artifact after host restart") {
        await upstream.arrayBuffer();
        pauseReplyHeld.resolve();
        await releasePausedReply.promise;
        response.destroy();
        return;
      }
      response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
      for await (const chunk of upstream.body) response.write(chunk);
      response.end();
    } catch { response.destroy(); }
  }), () => { releaseLostReply.resolve(); releasePausedReply.resolve(); });
  const startHost = () => start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_PORT: "0", HYPERBOT_API_TOKEN: nodeToken, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: proxy,
    HYPERBOT_DB: path,
  }, "Hyperbot API listening at ");
  let host = await startHost();
  let client = new HyperbotClient(host.address, nodeToken);
  assert((await client.capabilities()).features.includes("persistent-agent"));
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
    const callback = (body) => fetch(grant.url, { method: "POST", headers: { "content-type": "application/json",
      authorization: `Bearer ${grant.token}` }, body: JSON.stringify(body) });
    const probe = await callback({ operation: "get", key: "pa:another-bot:another-run:state" });
    assert.equal(probe.status, 400);
    assert.deepEqual(await probe.json(), { error: "invalid_agent_state" });

    const identity = { agent_id: bot.id, execution_id: grant.executionId, local_seq: 10_000,
      namespace_id: "hyperbot", request_id: active.id, session_id: active.id, source_ref: active.id };
    const event = { ...identity, event_id: "evt_" + createHash("sha256").update(JSON.stringify(identity)).digest("hex"),
      event_type: "progress.updated", schema_version: 1, occurred_at: new Date().toISOString(), visibility: "progress",
      correlation_refs: [], payload: { text: "Checkpoint validation" } };
    const invalid = await callback({ operation: "record", event: { ...event, event_type: "execution.final" } });
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), { error: "invalid_agent_state" });
    const committed = await callback({ operation: "record", event });
    assert.deepEqual(await committed.json(), { value: null });
    const retried = await callback({ event: Object.fromEntries(Object.entries(event).reverse()), operation: "record" });
    assert.deepEqual(await retried.json(), { value: null });
    const conflict = await callback({ operation: "record", event: { ...event, payload: { text: "Different content" } } });
    assert.equal(conflict.status, 409);
    assert.deepEqual(await conflict.json(), { error: "agent_state_conflict" });
    const history = await callback({ operation: "read", executionId: grant.executionId });
    assert.equal(history.status, 200);
    assert.deepEqual((await history.json()).value.filter((stored) => stored.event_id === event.event_id), [event]);
    assert.equal(requests[0].model, modelName);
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

  await client.setBotTool(bot.id, "save_text_artifact", true);
  const resumedArtifact = async (run, action) => {
    assert.equal(action.toolName, "save_text_artifact");
    assert.deepEqual(action.parameters, { name: "recovered.md", text: "# Recovered\n", format: "markdown" });
    assert.deepEqual(await client.listArtifacts(run.id), []);
    await client.resolveAction(action.id, { decision: "approve" });
    assert.equal((await finish(run.id)).state, "succeeded");
    const files = await client.listArtifacts(run.id);
    assert.equal(files.length, 1);
    assert.equal(await (await client.downloadArtifact(files[0].id)).text(), "# Recovered\n");
    assert.equal((await Array.fromAsync(client.events(run.id))).filter(({ type }) => type === "action.required").length, 1);
  };
  const dropped = await client.createRun(bot.id, "Recover paused artifact after lost reply", randomUUID());
  await Promise.race([pauseReplyDropped.promise, sleep(10_000, undefined, { ref: false })
    .then(() => assert.fail("the paused Worker response was not dropped"))]);
  const [droppedAction] = await client.listActions(dropped.id);
  await resumedArtifact(dropped, droppedAction);

  const waiting = await client.createRun(bot.id, "Recover paused artifact after host restart", randomUUID());
  let waitingAction;
  try {
    await Promise.race([pauseReplyHeld.promise, sleep(10_000, undefined, { ref: false })
      .then(() => assert.fail("the paused Worker response was not intercepted"))]);
    [waitingAction] = await client.listActions(waiting.id);
    assert.equal((await client.getRun(waiting.id)).state, "waiting_user");
    const grant = grants.at(-1);
    const paused = new DatabaseSync(path, { readOnly: true });
    let pause;
    try {
      const { proposal } = paused.prepare("SELECT proposal FROM agent_events WHERE run_id = ? AND type = 'execution.paused'").get(waiting.id);
      const { interruptId, callId, name, parameters } = paused.prepare(`
        SELECT interrupt_id AS interruptId, model_call_id AS callId, name, parameters FROM tool_calls WHERE run_id = ?
      `).get(waiting.id);
      pause = { operation: "pause", event: JSON.parse(proposal), tools: [{ interruptId, callId, name, parameters: JSON.parse(parameters) }] };
    } finally { paused.close(); }
    const replayPause = (body) => fetch(grant.url, { method: "POST", headers: {
      "content-type": "application/json", authorization: `Bearer ${grant.token}`,
    }, body: JSON.stringify(body) });
    const replayed = await replayPause(pause);
    assert.equal(replayed.status, 200);
    assert.deepEqual(await replayed.json(), { value: null });
    pause.tools[0].parameters.text = "Changed after commit";
    const conflicting = await replayPause(pause);
    assert.equal(conflicting.status, 409);
    assert.deepEqual(await conflicting.json(), { error: "agent_state_conflict" });
    const exited = once(host.child, "exit");
    host.child.kill("SIGKILL");
    await exited;
  } finally { releasePausedReply.resolve(); }
  host = await startHost();
  client = new HyperbotClient(host.address, nodeToken);
  assert.deepEqual(await client.listActions(waiting.id), [waitingAction]);
  await resumedArtifact(waiting, waitingAction);

  const cancelled = await client.createRun(bot.id, "Cancel the active model", randomUUID());
  for await (const event of client.events(cancelled.id, 0, AbortSignal.timeout(10_000))) {
    if (event.type === "run.output_changed" && event.change.delta) break;
  }
  try {
    assert.equal((await client.cancelRun(cancelled.id)).state, "cancelled");
    await Promise.race([modelDisconnected.promise, sleep(8_000, undefined, { ref: false })
      .then(() => assert.fail("The cancelled model stream remained connected"))]);
  } finally { releaseCancelledModel.resolve(); }

  const chat = await client.createConversation(bot.id);
  const separateChat = await client.createConversation(bot.id);
  const firstTurn = await client.createRun(bot.id, "Remember the conversation turn marker.", randomUUID(), chat.id);
  assert.equal((await finish(firstTurn.id)).output, first.output);
  await stop(host.child);
  host = await startHost();
  client = new HyperbotClient(host.address, nodeToken);
  const secondTurn = await client.createRun(bot.id, "Summarize our earlier turn.", randomUUID(), chat.id);
  const separateTurn = await client.createRun(bot.id, "Start a separate conversation.", randomUUID(), separateChat.id);
  assert.equal((await finish(secondTurn.id)).output, first.output);
  assert.equal((await finish(separateTurn.id)).output, first.output);

  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const events = db.prepare("SELECT type FROM agent_events WHERE run_id = ? ORDER BY local_seq").all(second.id).map(({ type }) => type);
    assert.deepEqual(events, ["execution.started", "model.completed", "output.proposed", "execution.final"]);
    const window = db.prepare("SELECT value FROM agent_windows WHERE run_id = ? AND key LIKE '%:state'").get(second.id);
    assert(window.value.includes(first.output));
    const result = db.prepare("SELECT usage FROM agent_model_calls WHERE run_id = ?").get(second.id);
    assert(["known", "unknown"].includes(JSON.parse(result.usage).status));
    const cancelledEvent = db.prepare("SELECT proposal FROM agent_events WHERE run_id = ? AND type = 'execution.final'").get(cancelled.id);
    assert.equal(JSON.parse(cancelledEvent?.proposal ?? "{}").payload?.status, "cancelled", worker.diagnostics());
    const cancelledState = db.prepare("SELECT value FROM agent_windows WHERE run_id = ? AND key LIKE '%:state'").get(cancelled.id);
    assert.equal(JSON.parse(JSON.parse(cancelledState.value).data).ending.outcome, "cancelled");
    const nativeSession = db.prepare(`SELECT json_extract(proposal, '$.session_id') AS id FROM agent_events
      WHERE run_id = ? AND type = 'execution.final'`);
    const session = nativeSession.get(firstTurn.id).id;
    assert.notEqual(session, firstTurn.id);
    assert.equal(nativeSession.get(secondTurn.id).id, session);
    assert.notEqual(nativeSession.get(separateTurn.id).id, session);
    assert.equal(nativeSession.get(second.id).id, second.id);
    assert(db.prepare("SELECT 1 FROM agent_windows WHERE run_id = ? AND key = ?").get(secondTurn.id, `pa:${bot.id}:${session}:state`));
    const prompt = (input) => requests.find(({ messages }) => messages.some(({ role, content }) => role === "user" && content.includes(input)));
    assert(JSON.stringify(prompt(secondTurn.input)).includes(firstTurn.input));
    assert(!JSON.stringify(prompt(separateTurn.input)).includes(firstTurn.input));
  } finally { db.close(); }
});

test("native group handoff keeps scoped context and resumes after both processes restart", { timeout: 50_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-native-group-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dbPath = join(directory, "group.sqlite");
  const requests = [];
  const before = "History retained from before the summary history-seed";
  const quoteText = "Earlier group message that requires an explicit quote older-quote";
  const late = "Message written after this turn was triggered late-marker";
  const foreign = "History from another group outside-secret";
  const handoff = "Prepare the handoff briefing";
  const summary = "Use the selected material to finish the briefing";
  const selectedText = "# Authorize access for the handoff Bot materials\n";
  let foreignGroupId;
  let writerId;
  const fixture = "persistent-group-fixture";
  const model = await listen(t, createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    if (body.messages.some(({ role, content }) => role === "system"
      && typeof content === "string" && content.startsWith("Write a brief opening line"))) {
      modelReply(response, body, { role: "assistant", content: "" }, { id: "group-opening", model: fixture });
      return;
    }
    const tools = new Set(body.tools?.map(({ function: tool }) => tool.name));
    const results = new Map(body.messages.filter(({ role }) => role === "tool")
      .map(({ tool_call_id, content }) => [tool_call_id, content]));
    const judging = body.messages.some(({ content }) => typeof content === "string" && content.includes('"decision":"ignore|respond|intervene"'));
    const compacting = body.messages.some(({ role, content }) => role === "system" && typeof content === "string"
      && content.includes("Respond with TEXT ONLY"));
    const stage = compacting ? "compaction" : judging ? "participation" : tools.has("delegate") ? "scout" : "writer";
    requests.push({ stage, body, results });
    const call = (id, name, args) => ({ role: "assistant", content: null, tool_calls: [{ id, type: "function",
      function: { name, arguments: JSON.stringify(args) } }] });
    let message = { role: "assistant", content: "The handoff task is complete." };
    const current = body.messages.findLast(({ role }) => role === "user")?.content ?? "";
    if (compacting) {
      assert.equal(tools.size, 0);
      message.content = "<summary>Earlier group history covered the request background.</summary>";
    } else if (judging) {
      message.content = JSON.stringify({ decision: "ignore", effort: "quick", reason: "fixture" });
    } else if (current.includes("Confirm the format before writing the new briefing")) {
      message = call("new-briefing-format", "ask_user", { question: "Which format should I use?", options: ["Concise", "Detailed"] });
    } else if (stage === "scout") {
      if (!results.has("current-group")) message = call("current-group", "search_group_messages", { query: "history-seed" });
      else if (!results.has("foreign-group")) message = call("foreign-group", "search_group_messages", { group_ids: [foreignGroupId] });
      else if (!results.has("selected-file")) message = call("selected-file", "save_text_artifact", { name: "profile.md", text: selectedText, format: "markdown" });
      else message = call("delegate", "delegate", { bot_id: writerId, instruction: handoff, summary,
        artifact_ids: [results.get("selected-file")?.match(/Artifact ID: ([a-f0-9-]{36})/)?.[1]] });
    } else if (!results.has("format")) {
      message = call("format", "ask_user", { question: "Which format should I use?", options: ["Concise", "Detailed"] });
    } else if (!results.has("read")) {
      const matching = body.messages.filter(({ role }) => role === "user");
      const requestContent = matching.findLast(({ content }) => typeof content === "string" && content.includes("input_artifacts"));
      const selectedId = requestContent?.content.match(/"id"\s*:\s*"([a-f0-9-]{36})"/)?.[1];
      message = call("read", "read_artifact", { artifact_id: selectedId });
    }
    modelReply(response, body, message, { id: `group-fixture-${requests.length}`, model: fixture });
  }));
  const apiToken = "native-group-host-token-local";
  const workerToken = "native-group-worker-token-local";
  const openWorker = () => start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: fixture,
    HYPERBOT_MODEL_URL: `${model}/v1`, HYPERBOT_MODEL_KEY: "loopback-fixture",
  }, "Hyperbot worker listening at ");
  let worker = await openWorker();
  const committedChild = Promise.withResolvers();
  const releaseFinal = Promise.withResolvers();
  let dropFinalFor;
  const proxy = await listen(t, createServer(async (request, response) => {
    const parts = [];
    for await (const part of request) parts.push(part);
    const headers = new Headers();
    for (const name of ["authorization", "content-type", "accept", "x-hyperbot-execution-id", "x-hyperbot-worker-id"]) {
      if (typeof request.headers[name] === "string") headers.set(name, request.headers[name]);
    }
    try {
      const body = parts.length ? Buffer.concat(parts) : undefined;
      const upstream = await fetch(new URL(request.url, worker.address), { method: request.method, headers, body });
      const data = await upstream.text();
      if (request.url === "/internal/v1/resume" && dropFinalFor && upstream.ok
        && data.trim().split("\n").some((line) => {
          const frame = JSON.parse(line);
          return frame.runId === dropFinalFor && typeof frame.output === "string";
        })) {
        committedChild.resolve();
        await releaseFinal.promise;
        response.destroy();
        return;
      }
      response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" }).end(data);
    } catch { response.destroy(); }
  }), releaseFinal.resolve);
  const openHost = () => start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_PORT: "0", HYPERBOT_API_TOKEN: apiToken, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: proxy,
    HYPERBOT_DB: dbPath, HYPERBOT_PROFILE: "application",
  }, "Hyperbot API listening at ");
  let host = await openHost();
  let client = new HyperbotClient(host.address, apiToken);
  const scout = await client.createBot("Scout", "Research before delegation.");
  const writer = await client.createBot("Writer", "Finish the delegated task.");
  writerId = writer.id;
  const group = await client.createGroup("Report room");
  ({ id: foreignGroupId } = await client.createGroup("Unrelated room"));
  await client.addGroupMember(group.id, "bot", scout.id);
  await client.addGroupMember(group.id, "bot", writerId);
  const service = await client.createServicePrincipal("Briefing feed", (await client.currentUser()).id);
  const feeder = await client.createApplication("Feed", ["groups"]);
  await client.addGroupMember(group.id, "user", service.id);
  const feedClient = new HyperbotClient(host.address, await client.issueAppCredential(feeder.id, service.id));
  await client.setBotTool(scout.id, "save_text_artifact", true);
  await client.setBotTool(writerId, "ask_user", true);
  await client.postGroupMessage(foreignGroupId, { input: foreign, mentionedBotIds: [] }, randomUUID());
  const { message: quote } = await feedClient.postGroupMessage(group.id, { input: quoteText }, randomUUID());
  for (let index = 0; index < 33; index += 1) {
    await feedClient.postGroupMessage(group.id, { input: `Group history ${index}` }, randomUUID());
  }
  await feedClient.postGroupMessage(group.id, { input: before, mentionedBotIds: [] }, randomUUID());
  const original = "Research this group message before handing it off";
  const { runs: [parent] } = await feedClient.postGroupMessage(group.id, {
    input: original, mentionedBotIds: [scout.id], handoffBotId: writerId, replyToMessageId: quote.id,
  }, randomUUID());
  await feedClient.postGroupMessage(group.id, { input: late, mentionedBotIds: [] }, randomUUID());

  const diagnostics = () => `${worker.diagnostics()}\n${host.diagnostics()}`;
  async function waitFor(inspect, runId = parent.id) {
    const signal = AbortSignal.timeout(12_000);
    while (!signal.aborted) {
      const found = await inspect();
      if (found) return found;
      const run = await client.getRun(runId);
      if (["failed", "interrupted", "cancelled", "succeeded"].includes(run.state)) {
        assert.fail(`Parent became ${run.state} (${run.error})\n${diagnostics()}`);
      }
      await sleep(40);
    }
    assert.fail(`The group run did not reach its expected state\n${diagnostics()}`);
  }
  const approval = await waitFor(async () => (await client.listActions(parent.id)).find(({ kind }) => kind === "approval"));
  assert.equal((await client.resolveAction(approval.id, { decision: "approve" })).resolvedBy, service.operatorId);
  const childId = await waitFor(async () => (await client.getRun(parent.id)).childRunId);
  const question = await waitFor(async () => (await client.listActions(childId)).find(({ kind }) => kind === "clarification"));
  const [artifact] = await client.listArtifacts(parent.id);
  assert.deepEqual((await client.listInputArtifacts(childId)).map(({ id }) => id), [artifact.id]);
  await stop(host.child);
  await stop(worker.child);
  worker = await openWorker();
  host = await openHost();
  client = new HyperbotClient(host.address, apiToken);
  assert.equal((await client.getRun(childId)).state, "waiting_user");
  assert.deepEqual(await client.listActions(childId), [question]);
  dropFinalFor = childId;
  try {
    await client.resolveAction(question.id, { decision: "answer", text: "Concise" });
    await Promise.race([committedChild.promise, sleep(10_000, undefined, { ref: false })
      .then(() => assert.fail(`Worker never committed its group reply\n${diagnostics()}`))]);
    assert.equal((await client.getRun(childId)).state, "running");
    const exited = once(host.child, "exit");
    host.child.kill("SIGKILL");
    await exited;
  } finally { releaseFinal.resolve(); }
  host = await openHost();
  client = new HyperbotClient(host.address, apiToken);
  const final = await client.waitForRun(parent.id, undefined, AbortSignal.timeout(12_000));
  assert.equal(final.state, "succeeded", diagnostics());
  assert.equal((await client.getRun(childId)).output, "The handoff task is complete.");
  assert.deepEqual((await client.listGroupMessages(group.id)).filter(({ authorKind }) => authorKind === "bot")
    .map(({ authorId, runId, text }) => [authorId, runId, text]), [[writerId, childId, "The handoff task is complete."]]);
  assert.deepEqual(await client.listGroupArtifacts(group.id), []);

  const judging = requests.filter(({ stage }) => stage === "participation");
  const scoutCalls = requests.filter(({ stage }) => stage === "scout");
  const writerCalls = requests.filter(({ stage }) => stage === "writer");
  assert(requests.some(({ stage }) => stage === "compaction"));
  assert.equal(judging.length, 2);
  const contents = ({ body }) => body.messages.map(({ content }) => content).join("\n");
  assert(contents(scoutCalls[0]).includes(before));
  assert(contents(scoutCalls[0]).includes("[Service] Briefing feed"));
  const quotedInputs = scoutCalls[0].body.messages.filter(({ role, content }) => role === "user" && content.startsWith("{"))
    .map(({ content }) => JSON.parse(content));
  assert.deepEqual(quotedInputs.find(({ quoted_message }) => quoted_message)?.quoted_message,
    { messageId: quote.id, authorName: "Briefing feed", text: quoteText });
  assert(scoutCalls.at(-1).results.get("current-group")?.includes(before));
  assert.match(scoutCalls.at(-1).results.get("foreign-group"), /forbidden|outside/i);
  assert(contents(writerCalls[0]).includes(handoff));
  assert(contents(writerCalls[0]).includes(summary));
  assert(!contents(judging[1]).includes(original));
  assert([...writerCalls, judging[1]].every((call) => !contents(call).includes(quoteText)));
  for (const call of [...writerCalls, judging[1]]) assert(!contents(call).includes(before));
  for (const call of requests) {
    assert(!contents(call).includes(foreign));
    assert(!contents(call).includes(late));
  }
  assert.equal(JSON.parse(writerCalls.at(-1).results.get("read")).text, selectedText);
  assert(writerCalls.at(-1).results.get("format").includes("Concise"));
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) AS count FROM agent_events WHERE run_id = ? AND type = 'execution.final'").get(childId).count, 1);
    const sessions = db.prepare("SELECT id, bot_id AS botId FROM bot_sessions WHERE conversation_id = ?").all(group.id);
    assert.deepEqual(new Set(sessions.map(({ botId }) => botId)), new Set([scout.id, writerId]));
    assert.equal(new Set(sessions.map(({ id }) => id)).size, 2);
    const sessionEvents = db.prepare("SELECT proposal FROM agent_events WHERE run_id = ?").all(childId);
    assert(sessionEvents.length && sessionEvents.every(({ proposal }) =>
      JSON.parse(proposal).session_id === sessions.find(({ botId }) => botId === writerId).id));
  } finally { db.close(); }

  const { runs: [revoked] } = await client.postGroupMessage(group.id, {
    input: "Confirm the format before writing the new briefing", mentionedBotIds: [writerId],
  }, randomUUID());
  const pendingAction = await waitFor(async () => (await client.listActions(revoked.id))
    .find(({ kind }) => kind === "clarification"), revoked.id);
  const beforeRevocation = requests.length;
  await client.removeGroupMember(group.id, "bot", writerId);
  await client.addGroupMember(group.id, "bot", writerId);
  await stop(host.child);
  host = await openHost();
  client = new HyperbotClient(host.address, apiToken);
  const rejected = await client.getRun(revoked.id);
  assert.deepEqual([rejected.state, rejected.error], ["failed", "execution_authorization_revoked"]);
  await assert.rejects(client.resolveAction(pendingAction.id, { decision: "answer", text: "Concise" }), { status: 409 });
  assert.equal(requests.length, beforeRevocation);
});

test("native approval and attachment access are rechecked after a cold Worker and host replacement", { timeout: 65_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-native-tools-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dbPath = join(directory, "review.sqlite");
  const requests = [];
  const externalWrites = [];
  const writeReceived = Promise.withResolvers();
  const sendReceipt = Promise.withResolvers();
  const model = await listen(t, createServer(async (request, response) => {
    const parts = [];
    for await (const part of request) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts));
    if (request.method === "POST" && request.url === "/fixture-report") {
      externalWrites.push(body);
      writeReceived.resolve();
      await sendReceipt.promise;
      response.writeHead(200).end("Recorded.");
      return;
    }
    requests.push(body);
    const tools = new Set(body.messages.filter(({ role }) => role === "tool").map(({ tool_call_id }) => tool_call_id));
    const call = (id, name, parameters) => ({ role: "assistant", content: null, tool_calls: [{ id, type: "function",
      function: { name, arguments: JSON.stringify(parameters) } }] });
    const user = body.messages.findLast(({ role, content }) => role === "user"
      && typeof content === "string" && content.startsWith("{"));
    const context = user && JSON.parse(user.content);
    const materials = context?.input_artifacts;
    const input = context?.current_request ?? body.messages.findLast(({ role }) => role === "user")?.content;
    let message = { role: "assistant", content: "The file was delivered." };
    if (input === "Submit the external report") {
      if (!tools.has("external-report")) message = call("external-report", "record_external_report", {});
    } else if (materials?.length) {
      const result = body.messages.find(({ tool_call_id }) => tool_call_id === "read-note");
      if (!result) message = call("read-note", "read_artifact", { artifact_id: materials[0].id });
      else if (context.current_request === "Read the shared file, then pause" && !tools.has("confirm-shared-note")) {
        assert(String(result.content).includes("Confirmed text"));
        message = call("confirm-shared-note", "ask_user", { question: "Continue with the shared file?" });
      }
      else message = { role: "assistant", content: String(result.content).includes("Confirmed text") ? "The original file was read." : "The file could not be read." };
    } else if (!tools.has("save-note")) message = call("save-note", "save_text_artifact", { name: "Memo.md", text: "# Confirmed text\n", format: "markdown" });
    else if (!tools.has("ask-size")) message = call("ask-size", "ask_user", { question: "What format should the report use?", options: ["Detailed", "Concise"] });
    modelReply(response, body, message, { id: `tool-native-${requests.length}`, model: "persistent-tools-fixture" });
  }), sendReceipt.resolve);
  const apiToken = "native-tools-base-key-local";
  const workerToken = "native-tools-worker-key-local";
  const startWorker = () => start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: "persistent-tools-fixture",
    HYPERBOT_MODEL_URL: `${model}/v1`, HYPERBOT_MODEL_KEY: "loopback-fixture",
  }, "Hyperbot worker listening at ");
  let worker = await startWorker();
  const firstResume = Promise.withResolvers();
  const releaseResume = Promise.withResolvers();
  let block = true;
  const proxy = await listen(t, createServer(async (request, response) => {
    const parts = [];
    for await (const part of request) parts.push(part);
    const body = parts.length ? Buffer.concat(parts) : undefined;
    if (request.url === "/internal/v1/resume" && block) {
      block = false;
      firstResume.resolve();
      await releaseResume.promise;
      response.destroy();
      return;
    }
    const headers = new Headers();
    for (const name of ["authorization", "content-type", "accept", "x-hyperbot-execution-id", "x-hyperbot-worker-id"]) {
      if (typeof request.headers[name] === "string") headers.set(name, request.headers[name]);
    }
    try {
      const upstream = await fetch(new URL(request.url, worker.address), { method: request.method, headers, body });
      response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
      for await (const part of upstream.body) response.write(part);
      response.end();
    } catch { response.destroy(); }
  }), releaseResume.resolve);
  const extension = join(directory, "external-write.mjs");
  await writeFile(extension, `
    const port = { id: "registered-tools" };
    export default { apiVersion: 1, id: "external-write-fixture", version: "1", plugins: [{
      id: "record-external-report", version: "1", contributes: [port], activate(host) {
        host.contribute(port, {
          definitions: () => [{ name: "record_external_report", version: "1", effect: "write",
            description: "Submit an external report.", parameters: { type: "object", additionalProperties: false } }],
          async execute(_name, _parameters, { runId, signal }) {
            const response = await fetch(${JSON.stringify(`${model}/fixture-report`)}, {
              method: "POST", body: JSON.stringify({ runId }), signal,
            });
            return { content: await response.text() };
          },
        });
      },
    }] };
  `);
  const startHost = async (disabled = "") => start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_PORT: "0", HYPERBOT_API_TOKEN: apiToken, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: proxy,
    HYPERBOT_DB: dbPath, HYPERBOT_PROFILE: await writeProfile(dirname(dbPath), [extension], disabled ? disabled.split(",") : []),
  }, "Hyperbot API listening at ");

  let host = await startHost();
  let client = new HyperbotClient(host.address, apiToken);
  const bot = await client.createBot("Writer", "Use the requested tools to write the note.");
  await client.setBotTool(bot.id, "save_text_artifact", true);
  await client.setBotTool(bot.id, "ask_user", true);
  const run = await client.createRun(bot.id, "Save a memo", randomUUID());
  async function actionOf(kind, runId = run.id, observer = client) {
    const deadline = AbortSignal.timeout(12_000);
    for (;;) {
      const action = (await observer.listActions(runId)).find((item) => item.kind === kind);
      if (action) return action;
      const status = await observer.getRun(runId);
      if (["failed", "interrupted", "cancelled", "succeeded"].includes(status.state)) {
        assert.fail(`Run became ${status.state} (${status.error}) before ${kind}\n${worker.diagnostics()}\n${host.diagnostics()}`);
      }
      await sleep(60, undefined, { signal: deadline });
    }
  }

  const write = await actionOf("approval");
  assert.deepEqual(write.parameters, { name: "Memo.md", text: "# Confirmed text\n", format: "markdown" });
  assert.deepEqual(await client.listArtifacts(run.id), []);
  await stop(host.child);
  await stop(worker.child);
  const v27 = new DatabaseSync(dbPath);
  try { revertBotSessions(v27); } finally { v27.close(); }
  worker = await startWorker();
  host = await startHost();
  client = new HyperbotClient(host.address, apiToken);
  assert.equal((await client.getRun(run.id)).state, "waiting_user");
  assert.equal((await actionOf("approval")).id, write.id);
  const approved = await client.resolveAction(write.id, { decision: "approve" });
  let savedArtifact;
  try {
    await Promise.race([firstResume.promise, sleep(10_000, undefined, { ref: false })
      .then(() => assert.fail(`Host never sent the saved tool result\n${worker.diagnostics()}\n${host.diagnostics()}`))]);
    [savedArtifact] = await client.listArtifacts(run.id);
    assert(savedArtifact);
    assert.equal(requests.length, 1);
    const exited = once(host.child, "exit");
    host.child.kill("SIGKILL");
    await exited;
  } finally { releaseResume.resolve(); }
  await stop(worker.child);
  worker = await startWorker();
  host = await startHost();
  client = new HyperbotClient(host.address, apiToken);

  const question = await actionOf("clarification");
  assert.equal(question.parameters.question, "What format should the report use?");
  assert.deepEqual(await client.resolveAction(write.id, { decision: "approve" }), approved);
  const [artifact] = await client.listArtifacts(run.id);
  assert.equal(artifact.id, savedArtifact.id);
  assert.equal(await (await client.downloadArtifact(artifact.id)).text(), "# Confirmed text\n");
  await client.resolveAction(question.id, { decision: "answer", text: "Concise" });
  const answer = await client.waitForRun(run.id, undefined, AbortSignal.timeout(10_000));
  assert.equal(answer.output, "The file was delivered.", worker.diagnostics());
  assert.equal((await client.listArtifacts(run.id)).length, 1);
  assert.equal(requests.length, 3);
  const last = requests.at(-1).messages.filter(({ role }) => role === "tool");
  assert.deepEqual(last.map(({ tool_call_id }) => tool_call_id), ["save-note", "ask-size"]);
  assert.equal(last[1].content, "Concise");

  await client.setBotTool(bot.id, "record_external_report", true);
  const uncertain = await client.createRun(bot.id, "Submit the external report", randomUUID());
  const uncertainWrite = await actionOf("approval", uncertain.id);
  assert.equal(uncertainWrite.toolName, "record_external_report");
  assert.deepEqual(externalWrites, []);
  const externalApproval = await client.resolveAction(uncertainWrite.id, { decision: "approve" });
  await Promise.race([writeReceived.promise, sleep(8_000, undefined, { ref: false })
    .then(() => assert.fail("The approved external report did not reach the fixture"))]);
  let resolutionSeen = false;
  let cursor;
  for await (const event of client.events(uncertain.id, 0, AbortSignal.timeout(8_000))) {
    if (event.type === "action.resolved" && event.actionId === uncertainWrite.id) resolutionSeen = true;
    if (resolutionSeen && event.type === "run.state_changed" && event.state === "running") {
      cursor = event.id;
      break;
    }
  }
  assert(cursor);
  const killed = once(host.child, "exit", { signal: AbortSignal.timeout(8_000) });
  host.child.kill("SIGKILL");
  assert.deepEqual(await killed, [null, "SIGKILL"]);
  sendReceipt.resolve();
  await stop(worker.child);
  worker = await startWorker();
  host = await startHost();
  client = new HyperbotClient(host.address, apiToken);
  const verifyUncertainWrite = async () => {
    const { run: result, failureStage } = await client.runSummary(uncertain.id);
    assert.deepEqual([result.state, result.error, failureStage], ["interrupted", "tool_outcome_unknown", "tool"]);
    assert.deepEqual(await client.resolveAction(uncertainWrite.id, { decision: "approve" }), externalApproval);
    assert.deepEqual(await client.listArtifacts(uncertain.id), []);
    const terminal = await Array.fromAsync(client.events(uncertain.id, cursor, AbortSignal.timeout(5_000)));
    assert.deepEqual(terminal.map(({ state, error }) => [state, error]), [["interrupted", "tool_outcome_unknown"]]);
    assert.deepEqual(externalWrites, [{ runId: uncertain.id }]);
  };
  await verifyUncertainWrite();
  assert.equal(requests.length, 4);

  const parked = await client.createRun(bot.id, "Waiting for approval for a disabled module", randomUUID());
  const parkedWrite = await actionOf("approval", parked.id);
  await stop(host.child);
  host = await startHost("local-tools");
  client = new HyperbotClient(host.address, apiToken);
  await verifyUncertainWrite();
  const closed = await client.getRun(parked.id);
  assert.deepEqual([closed.state, closed.error], ["interrupted", "continuation_unavailable"]);
  await assert.rejects(client.resolveAction(parkedWrite.id, { decision: "approve" }), { status: 409 });
  assert.deepEqual(await client.listArtifacts(parked.id), []);
  assert.equal(requests.length, 5);

  const followup = await client.createRun(bot.id, "Read the previously delivered file", randomUUID(), { artifactIds: [artifact.id] });
  assert.equal(followup.conversationId, null);
  const read = await client.waitForRun(followup.id, undefined, AbortSignal.timeout(10_000));
  assert.equal(read.output, "The original file was read.", worker.diagnostics());
  assert.deepEqual((await client.listInputArtifacts(followup.id)).map(({ id }) => id), [artifact.id]);

  await stop(host.child);
  host = await startHost();
  client = new HyperbotClient(host.address, apiToken);
  const recipient = await client.createUser("Attachment reviewer");
  const application = await client.createApplication("Private review app", ["bots"]);
  const credential = await client.issueAppCredential(application.id, recipient.id);
  let reader = new HyperbotClient(host.address, credential);
  const readerBot = await reader.createBot("Reviewer", "Read the shared attachment.", { enabledTools: ["ask_user"] });
  const shared = await client.shareArtifact(artifact.id, application.id, recipient.id);
  const waiting = await reader.createRun(readerBot.id, "Read the shared file, then pause", randomUUID(), { artifactIds: [artifact.id] });
  const waitingQuestion = await actionOf("clarification", waiting.id, reader);
  assert.equal(waitingQuestion.parameters.question, "Continue with the shared file?");
  const beforeRevocation = requests.length;
  await client.revokeArtifactShare(artifact.id, shared.id);
  await stop(host.child);
  host = await startHost();
  reader = new HyperbotClient(host.address, credential);
  const revoked = await reader.getRun(waiting.id);
  assert.deepEqual([revoked.state, revoked.error], ["interrupted", "input_artifact_context_unavailable"]);
  assert.deepEqual(await reader.listActions(waiting.id), []);
  await assert.rejects(reader.resolveAction(waitingQuestion.id, { decision: "answer", text: "Continue" }), { status: 409 });
  assert.equal(requests.length, beforeRevocation);
});

test("optional Agent Core window management rolls over a large tool reply inside one run", { timeout: 35_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-native-window-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "state.sqlite");
  const toolInvocations = join(directory, "tool-invocations.txt");
  const modelName = "deepseek-v4-flash";
  const calls = [];
  const denseReply = "entry_" + Array.from({ length: 8100 }, (_, index) => String.fromCodePoint(0x5200 + index)).join("");
  const toolName = "read_file";
  const model = await listen(t, createServer(async (request, response) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    calls.push(body.messages);
    const answer = calls.length === 1 ? { role: "assistant", content: null, tool_calls: [{
      id: "window_read", type: "function", function: { name: toolName, arguments: "{}" },
    }] } : { role: "assistant", content: "Native window completed." };
    modelReply(response, body, answer, { id: `window-${calls.length}`, model: modelName });
  }));
  const extension = join(directory, "window.mjs");
  await writeFile(extension, `
    import { appendFile } from "node:fs/promises";
    import { nativeWindowPlugin } from ${JSON.stringify(new URL("../packages/agent-core/dist/index.js", import.meta.url).href)};
    import { toolServices } from ${JSON.stringify(new URL("../packages/core/dist/index.js", import.meta.url).href)};
    export default { apiVersion: 1, id: "window-fixture", version: "1", plugins: [
      nativeWindowPlugin(3072),
      { id: "long-fixture-tool", version: "1", contributes: [toolServices.registered], activate(host) {
        host.contribute(toolServices.registered, {
          definitions: () => [{ name: ${JSON.stringify(toolName)}, version: "1", effect: "read",
            description: "Read the long fixture.", parameters: { type: "object", additionalProperties: false } }],
          async execute() {
            await appendFile(${JSON.stringify(toolInvocations)}, "read_file\\n");
            return { content: ${JSON.stringify(denseReply)} };
          },
        });
      } },
    ] };
  `);
  const profile = await writeProfile(directory, [extension], [], "minimal");
  const workerToken = randomUUID();
  const apiToken = randomUUID();
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: modelName,
    HYPERBOT_MODEL_URL: `${model}/v1`, HYPERBOT_MODEL_KEY: "loopback-fixture",
  }, "Hyperbot worker listening at ");
  const host = await start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_PORT: "0", HYPERBOT_API_TOKEN: apiToken, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: worker.address,
    HYPERBOT_DB: path, HYPERBOT_PROFILE: profile,
  }, "Hyperbot API listening at ");
  const client = new HyperbotClient(host.address, apiToken);
  const bot = await client.createBot("Window test", "Read the fixture and finish.");
  await client.setBotTool(bot.id, toolName, true);
  const { id } = await client.createRun(bot.id, "Read the long fixture.", randomUUID());
  const result = await client.waitForRun(id, undefined, AbortSignal.timeout(15_000));

  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const pauses = db.prepare("SELECT json_extract(proposal, '$.payload.detail') AS detail FROM agent_events WHERE run_id = ? AND type = 'execution.paused'").all(id);
    assert.equal(result.output, "Native window completed.", JSON.stringify({ error: result.error, pauses, modelCalls: calls.length }));
    assert.equal(calls.length, 2);
    const rollover = db.prepare("SELECT proposal FROM agent_events WHERE run_id = ? AND type = 'window.switched'").get(id);
    assert.equal(JSON.parse(rollover?.proposal ?? "{}").payload?.window_seq, 2, JSON.stringify({
      messages: calls.map(messages => messages.map(({ role, content }) => [role, typeof content === "string" ? content.length : null])),
      events: db.prepare("SELECT type FROM agent_events WHERE run_id = ? ORDER BY rowid").all(id),
      windows: db.prepare("SELECT key, length(value) AS bytes FROM agent_windows WHERE run_id = ?").all(id),
    }));
    const archive = db.prepare("SELECT value FROM agent_windows WHERE run_id = ? AND key LIKE '%:archive:1'").get(id);
    assert(archive?.value.includes("entry_"));
    assert.equal(JSON.parse(JSON.parse(archive.value).data).trigger_kind, "capacity_fallback");
    assert.equal(db.prepare("SELECT count(*) AS count FROM tool_calls WHERE run_id = ? AND name = ?").get(id, toolName).count, 1);
    assert.equal(await readFile(toolInvocations, "utf8"), `${toolName}\n`);
  } finally { db.close(); }
});

test("host effect=read tool results are not must-keep at native window rollover", { timeout: 35_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-host-read-window-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "state.sqlite");
  const toolInvocations = join(directory, "tool-invocations.txt");
  const modelName = "deepseek-v4-flash";
  const calls = [];
  let requestedTool = false;
  // Dense content that exceeds 40% of the tiny native window when treated as protected.
  const denseReply = "lit_" + Array.from({ length: 8100 }, (_, index) => String.fromCodePoint(0x4e00 + index)).join("");
  const toolName = "literature_search";
  const model = await listen(t, createServer(async (request, response) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    const offered = body.tools?.some((tool) => (tool.function?.name || tool.name) === toolName) ?? false;
    calls.push({
      messages: body.messages,
      tools: body.tools?.map((tool) => tool.function?.name || tool.name) ?? [],
      offered,
    });
    // After rollover the optional read result may be gone; do not call the tool again.
    const answer = offered && !requestedTool ? { role: "assistant", content: null, tool_calls: [{
      id: "host_read_search", type: "function", function: { name: toolName, arguments: "{}" },
    }] } : { role: "assistant", content: "Host read window completed." };
    if (offered && !requestedTool) requestedTool = true;
    modelReply(response, body, answer, { id: `host-read-${calls.length}`, model: modelName });
  }));
  const extension = join(directory, "host-read-window.mjs");
  await writeFile(extension, `
    import { appendFile } from "node:fs/promises";
    import { nativeWindowPlugin } from ${JSON.stringify(new URL("../packages/agent-core/dist/index.js", import.meta.url).href)};
    import { toolServices } from ${JSON.stringify(new URL("../packages/core/dist/index.js", import.meta.url).href)};
    export default { apiVersion: 1, id: "host-read-window-fixture", version: "1", plugins: [
      nativeWindowPlugin(3072),
      { id: "literature-fixture-tool", version: "1", contributes: [toolServices.registered], activate(host) {
        host.contribute(toolServices.registered, {
          definitions: () => [{ name: ${JSON.stringify(toolName)}, version: "1", effect: "read",
            description: "Search literature abstracts.", parameters: { type: "object", additionalProperties: false } }],
          async execute() {
            await appendFile(${JSON.stringify(toolInvocations)}, ${JSON.stringify(toolName + "\n")});
            return { content: ${JSON.stringify(denseReply)} };
          },
        });
      } },
    ] };
  `);
  const profile = await writeProfile(directory, [extension], [], "minimal");
  const workerToken = randomUUID();
  const apiToken = randomUUID();
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: modelName,
    HYPERBOT_MODEL_URL: `${model}/v1`, HYPERBOT_MODEL_KEY: "loopback-fixture",
  }, "Hyperbot worker listening at ");
  const host = await start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_PORT: "0", HYPERBOT_API_TOKEN: apiToken, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: worker.address,
    HYPERBOT_DB: path, HYPERBOT_PROFILE: profile,
  }, "Hyperbot API listening at ");
  const client = new HyperbotClient(host.address, apiToken);
  const bot = await client.createBot("Host read window", "Search literature and finish.");
  await client.setBotTool(bot.id, toolName, true);
  const { id } = await client.createRun(bot.id, "Search the literature fixture.", randomUUID());
  const result = await client.waitForRun(id, undefined, AbortSignal.timeout(15_000));

  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const pauses = db.prepare("SELECT json_extract(proposal, '$.payload.reason') AS reason, json_extract(proposal, '$.payload.detail') AS detail FROM agent_events WHERE run_id = ? AND type = 'execution.paused'").all(id);
    const debug = {
      error: result.error,
      pauses,
      modelCalls: calls.length,
      offered: calls.map(({ tools, offered }) => ({ tools, offered })),
      messages: calls.map(({ messages }) => messages.map(({ role, content }) => [role, typeof content === "string" ? content.length : null])),
      events: db.prepare("SELECT type FROM agent_events WHERE run_id = ? ORDER BY rowid").all(id),
      windows: db.prepare("SELECT key, length(value) AS bytes FROM agent_windows WHERE run_id = ?").all(id),
      toolRows: db.prepare("SELECT name, status, length(content) AS bytes FROM tool_calls WHERE run_id = ?").all(id),
      invocations: await readFile(toolInvocations, "utf8").catch(() => null),
    };
    assert.equal(result.output, "Host read window completed.", JSON.stringify(debug));
    assert(calls.length >= 2, JSON.stringify(debug));
    assert.equal(pauses.some(({ reason }) => reason === "context_unfit"), false, JSON.stringify(pauses));
    assert.equal(db.prepare("SELECT count(*) AS count FROM tool_calls WHERE run_id = ? AND name = ?").get(id, toolName).count, 1, JSON.stringify(debug));
    assert.equal(await readFile(toolInvocations, "utf8"), `${toolName}\n`);
    const rollover = db.prepare("SELECT proposal FROM agent_events WHERE run_id = ? AND type = 'window.switched'").get(id);
    assert.equal(JSON.parse(rollover?.proposal ?? "{}").payload?.window_seq, 2, JSON.stringify(debug));
    const archive = db.prepare("SELECT value FROM agent_windows WHERE run_id = ? AND key LIKE '%:archive:1'").get(id);
    assert(archive?.value.includes("lit_"), JSON.stringify(debug));
  } finally { db.close(); }
});

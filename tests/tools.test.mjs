import assert from "node:assert/strict";
import { modelReply } from "./support/openai.mjs";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { createApi } from "../packages/http/dist/api.js";
import { Store } from "../packages/persistence/dist/store.js";
import { ToolRegistry } from "../packages/execution/dist/tools.js";
import { MemoryArtifactStore } from "../packages/persistence/dist/artifacts.js";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { start, stop } from "./support/process.mjs";

const ownerToken = "tools-test-owner-token-ci";
const workerToken = "tools-test-worker-token-ci";

async function pending(client, runId, kind) {
  const wait = AbortSignal.timeout(15_000);
  while (true) {
    const actions = await client.listActions(runId);
    const action = actions.find((item) => item.kind === kind);
    if (action) return action;
    const run = await client.getRun(runId);
    if (["failed", "interrupted", "succeeded", "cancelled"].includes(run.state)) {
      assert.fail(`Run reached ${run.state} (${run.error}) before expected ${kind}`);
    }
    await sleep(40, undefined, { signal: wait });
  }
}

test("PersistentAgent pauses, resumes addressed tools, and delivers an approved artifact", { timeout: 65_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-tools-"));
  const upstream = [];
  const slowStarted = Promise.withResolvers();
  const slowDisconnected = Promise.withResolvers();
  const model = createServer(async (request, response) => {
    assert.equal(request.url, "/v1/chat/completions");
    const parts = [];
    for await (const part of request) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts).toString("utf8"));
    const last = body.messages.at(-1);
    upstream.push(last);
    if (last.content === "Wait to be cancelled.") {
      const fallback = setTimeout(() => response.writeHead(502).end(), 6_000);
      response.once("close", () => {
        clearTimeout(fallback);
        if (!response.writableFinished) slowDisconnected.resolve();
      });
      slowStarted.resolve();
      return;
    }
    let message = { role: "assistant", content: "Independent task finished." };
    function call(id, name, args) {
      return { role: "assistant", content: null, tool_calls: [{
        id, type: "function", function: { name, arguments: JSON.stringify(args) },
      }] };
    }
    if (last.role === "user" && last.content === "Prepare a file") {
      assert(body.tools.some(({ function: tool }) => tool.name === "ask_user"));
      assert(body.tools.some(({ function: tool }) => tool.name === "save_text_artifact"));
      message = call("choice_1", "ask_user", { question: "Which format?", options: ["Text", "Markdown"] });
    } else if (last.tool_call_id === "choice_1") {
      assert.match(last.content, /Markdown/);
      message = call("file_1", "save_text_artifact", { name: "Daily report.md", text: "# Report\nReady.\n", format: "markdown" });
    } else if (last.tool_call_id === "file_1") {
      assert.match(last.content, /Artifact ID:/);
      message = { role: "assistant", content: "Report saved." };
    }
    modelReply(response, body, message, {
      id: `chatcmpl-${upstream.length}`, model: "hyperbot-fixture", usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
    });
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => model.close(resolve)));

  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken,
    HYPERBOT_WORKER_PORT: "0",
    HYPERBOT_MODEL: "hyperbot-fixture",
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`,
    HYPERBOT_MODEL_KEY: "loopback-fixture",
  }, "Hyperbot worker listening at ");
  const serverEnv = {
    HYPERBOT_PORT: "0", HYPERBOT_API_TOKEN: ownerToken, HYPERBOT_WORKER_TOKEN: workerToken,
    HYPERBOT_WORKER_URL: worker.address, HYPERBOT_DB: join(directory, "hyperbot.sqlite"), HYPERBOT_MAX_ACTIVE_RUNS: "1",
    HYPERBOT_PROFILE: "application",
  };
  const launch = () => start(t, process.execPath, "apps/server/dist/main.js", serverEnv, "Hyperbot API listening at ");
  const server = await launch();
  t.after(() => rm(directory, { recursive: true, force: true }));

  const client = new HyperbotClient(server.address, ownerToken);
  const user = await client.createUser("Reviewer");
  const viewer = await client.createApplication("Group viewer", ["groups"]);
  const viewerToken = await client.issueAppCredential(viewer.id, user.id);
  const observer = new HyperbotClient(server.address, viewerToken);
  const bot = await client.createBot("Writer", "Prepare the requested report.");
  await client.setBotTool(bot.id, "ask_user", true);
  await client.setBotTool(bot.id, "save_text_artifact", true);
  const enabled = (await client.listBotTools(bot.id)).filter(({ enabled }) => enabled);
  assert.deepEqual(enabled.map(({ name }) => name), ["ask_user", "save_text_artifact"]);
  const group = await client.createGroup("Approvals");
  await client.addGroupMember(group.id, "bot", bot.id);
  await client.addGroupMember(group.id, "user", user.id);
  const dispatch = await client.postGroupMessage(group.id, { input: "Prepare a file", mentionedBotIds: [bot.id] }, randomUUID());
  const runId = dispatch.runs[0].id;
  const question = await pending(client, runId, "clarification").catch((error) => {
    throw new Error(`${error.message}\n${worker.diagnostics()}\n${server.diagnostics()}`);
  });
  assert.equal((await observer.getRun(runId)).state, "waiting_user");
  assert.deepEqual(await observer.listActions(runId), []);
  await assert.rejects(observer.resolveAction(question.id, { decision: "answer", text: "Markdown" }), { status: 404 });
  await assert.rejects(client.resolveAction(question.id, { decision: "answer", text: "Invalid" }), { status: 400 });

  const other = await client.createBot("Independent", "Independent task");
  const separate = await client.createRun(other.id, "Run while the other task is parked.", randomUUID());
  assert.equal((await client.waitForRun(separate.id, undefined, AbortSignal.timeout(8_000))).output, "Independent task finished.");
  assert.equal((await client.getRun(runId)).state, "waiting_user");

  const answer = { decision: "answer", text: "Markdown" };
  const answered = await client.resolveAction(question.id, answer);
  assert.deepEqual(await client.resolveAction(question.id, answer), answered);
  await assert.rejects(client.resolveAction(question.id, { decision: "answer", text: "Text" }), { status: 409 });
  const approval = await pending(client, runId, "approval").catch((error) => {
    throw new Error(`${error.message}\n${worker.diagnostics()}\n${server.diagnostics()}`);
  });
  assert.equal(approval.parameters.name, "Daily report.md");
  assert.deepEqual(await client.listArtifacts(runId), []);
  await client.resolveAction(approval.id, { decision: "approve" });
  const completed = await client.waitForRun(runId, undefined, AbortSignal.timeout(10_000));
  assert.equal(completed.output, "Report saved.", worker.diagnostics());
  assert.deepEqual((await client.listGroupMessages(group.id)).map(({ text }) => text), ["Prepare a file", "Report saved."]);

  const [artifact] = await client.listArtifacts(runId);
  assert.equal(artifact.published, false);
  await assert.rejects(observer.downloadArtifact(artifact.id), { status: 404 });
  await assert.rejects(observer.previewArtifact(artifact.id), { status: 404 });
  const published = await client.publishArtifact(artifact.id);
  assert.deepEqual(await client.publishArtifact(artifact.id), published);
  assert.equal((await observer.previewArtifact(artifact.id)).text, "# Report\nReady.\n");
  const updates = await Array.fromAsync(client.events(runId));
  assert.deepEqual(updates.filter(({ type }) => type === "action.required").map(({ actionId }) => actionId), [question.id, approval.id]);
  assert.equal(updates.filter(({ type }) => type === "artifact.published").length, 1);

  const waiting = await client.createRun(bot.id, "Prepare a file", randomUUID());
  const waitingAction = await pending(client, waiting.id, "clarification");
  assert.equal((await client.cancelRun(waiting.id)).state, "cancelled");
  await assert.rejects(client.resolveAction(waitingAction.id, answer), { status: 409 });
  assert.deepEqual(await client.listActions(waiting.id), []);

  const active = await client.createRun(other.id, "Wait to be cancelled.", randomUUID());
  await slowStarted.promise;
  const follower = await client.createRun(other.id, "Continue after cancel.", randomUUID());
  await assert.rejects(observer.cancelRun(active.id), { status: 404 });
  assert.equal((await client.cancelRun(active.id)).state, "cancelled");
  assert.equal((await client.cancelRun(active.id)).state, "cancelled");
  const cancelTimer = setTimeout(() => slowDisconnected.reject(new Error("Worker did not close the model request")), 4_000);
  try {
    await slowDisconnected.promise;
  } finally {
    clearTimeout(cancelTimer);
  }
  assert.equal((await client.waitForRun(follower.id, undefined, AbortSignal.timeout(5_000))).output, "Independent task finished.");
  const cancelEvents = await Array.fromAsync(client.events(active.id));
  assert.deepEqual(cancelEvents.map(({ state }) => state), ["queued", "running", "cancelled"]);

  await stop(server.child);
  const restarted = await launch();
  t.after(() => stop(restarted.child));
  const next = new HyperbotClient(restarted.address, viewerToken);
  const file = await next.downloadArtifact(artifact.id);
  assert.match(file.headers.get("content-disposition"), /^attachment; filename\*=UTF-8''/);
  assert.equal(await file.text(), "# Report\nReady.\n");
});

test("artifact previews preserve a UTF-8 boundary and leave binary downloads intact", async (t) => {
  const store = new Store(":memory:");
  const artifacts = new MemoryArtifactStore();
  const app = createApi({ store, artifacts, token: ownerToken, memories: store, compressor: new RecentTurns(),
    retriever: new KeywordMemories(), runtime: { execute: async ({ runId }) => ({ protocol: 1, runId, output: "Done." }) } });
  t.after(() => app.close());
  const client = new HyperbotClient(await app.listen({ host: "127.0.0.1", port: 0 }), ownerToken);
  const bot = await client.createBot("File preview", "Finish the request.");
  const run = await client.createRun(bot.id, "Create a run to attach fixtures", randomUUID());
  await client.waitForRun(run.id, undefined, AbortSignal.timeout(5_000));
  function save(name, mediaType, content) {
    const id = randomUUID();
    artifacts.put(id, content);
    store.tools.registerArtifact({ id, runId: run.id, name, mediaType, size: content.length, createdAt: new Date().toISOString() });
    return id;
  }
  const text = "a".repeat(64 * 1024 - 1);
  const full = `${text}\u20ac continuation`;
  const file = save("report.txt", "text/plain", Buffer.from(full));
  assert.deepEqual(await client.previewArtifact(file), { id: file, name: "report.txt", mediaType: "text/plain", text, truncated: true });
  assert.equal(await (await client.downloadArtifact(file)).text(), full);
  const bytes = Buffer.from([0, 255, 16]);
  const binary = save("report.bin", "application/octet-stream", bytes);
  await assert.rejects(client.previewArtifact(binary), { status: 415, code: "artifact_preview_unavailable" });
  assert.deepEqual(Buffer.from(await (await client.downloadArtifact(binary)).arrayBuffer()), bytes);
});

test("uncertain writes are persisted once and never replayed", async (t) => {
  const store = new Store(":memory:");
  const def = { name: "write_once", version: "1", description: "Write once", effect: "write",
    parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false } };
  let writes = 0;
  let resumes = 0;
  let discarded = 0;
  const app = createApi({
    store, token: ownerToken, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories(),
    runtime: {
      execute: async ({ runId }) => ({ protocol: 1, runId, continuation: "deadbeef", tools: [
        { interruptId: "approval-1", callId: "call-1", name: "write_once", parameters: { value: "approved" } },
      ] }),
      resume: async () => { resumes++; throw new Error("Must not resume an uncertain write"); },
      discard: async () => { discarded++; },
    },
    tools: new ToolRegistry([{
      definitions: () => [def], async execute() { writes++; throw new Error("Provider disconnected after request"); },
    }]),
  });
  t.after(() => app.close());
  const client = new HyperbotClient(await app.listen({ port: 0, host: "127.0.0.1" }), ownerToken);
  const bot = await client.createBot("Writer", "Write if permitted");
  await client.setBotTool(bot.id, "write_once", true);
  const run = await client.createRun(bot.id, "write", randomUUID());
  const action = await pending(client, run.id, "approval");
  await client.resolveAction(action.id, { decision: "approve" });
  assert.equal((await client.waitForRun(run.id, undefined, AbortSignal.timeout(6_000))).error, "tool_outcome_unknown");
  await client.resolveAction(action.id, { decision: "approve" });
  assert.deepEqual([writes, resumes, discarded], [1, 0, 1]);
});

test("tool and app revocation close approvals and preserve in-flight writes as unknown outcomes", { timeout: 15_000 }, async (t) => {
  const store = new Store(":memory:");
  let started = Promise.withResolvers();
  let finished = Promise.withResolvers();
  let resumeCount = 0;
  let writes = 0;
  const app = createApi({
    store, token: ownerToken, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories(),
    runtime: {
      execute: async ({ runId }) => ({ protocol: 1, runId, continuation: "write-pause", tools: [
        { interruptId: "confirm", callId: "external-write", name: "post_report", parameters: {} },
      ] }),
      resume: async () => { resumeCount++; throw new Error("Must not resume an uncertain write"); },
    },
    tools: new ToolRegistry([{
      definitions: () => [{ name: "post_report", version: "1", description: "Post a report", effect: "write",
        parameters: { type: "object", additionalProperties: false } }],
      async execute(_name, _parameters, { signal }) {
        writes++;
        started.resolve(signal);
        await finished.promise;
        return { content: "Late receipt" };
      },
    }]),
  });
  t.after(async () => {
    finished.resolve();
    await app.close();
    assert.equal(resumeCount, 0);
  });
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const admin = new HyperbotClient(base, ownerToken);
  const bot = await admin.createBot("Publisher", "Post when confirmed");
  await admin.setBotTool(bot.id, "post_report", true);
  const otherBot = await admin.createBot("Independent publisher", "Post when confirmed");
  await admin.setBotTool(otherBot.id, "post_report", true);
  const untouched = await admin.createRun(otherBot.id, "Keep this approval", randomUUID());
  const untouchedAction = await pending(admin, untouched.id, "approval");
  const unstarted = await admin.createRun(bot.id, "Revoke before approval", randomUUID());
  const unstartedAction = await pending(admin, unstarted.id, "approval");
  await admin.setBotTool(bot.id, "post_report", false);
  assert.deepEqual(await admin.listActions(unstarted.id), []);
  assert.equal((await admin.getRun(unstarted.id)).error, "execution_authorization_revoked");
  const events = await Array.fromAsync(admin.events(unstarted.id));
  assert(events.some(({ type, actionId }) => type === "action.expired" && actionId === unstartedAction.id));
  await admin.setBotTool(bot.id, "post_report", true);
  await assert.rejects(admin.resolveAction(unstartedAction.id, { decision: "approve" }), { status: 409 });
  assert.equal(writes, 0);
  assert.deepEqual(await admin.listActions(untouched.id), [untouchedAction]);
  await admin.cancelRun(untouched.id);
  const registered = await admin.createApplication("Original publisher", ["bots"]);
  const submitter = new HyperbotClient(base, await admin.issueAppCredential(registered.id, (await admin.currentUser()).id));
  const run = await submitter.createRun(bot.id, "Publish the report", randomUUID());
  const approval = await pending(submitter, run.id, "approval");
  await submitter.resolveAction(approval.id, { decision: "approve" });
  await started.promise;
  await admin.disableApplication(registered.id);
  const outcome = await admin.getRun(run.id);
  assert.deepEqual([outcome.state, outcome.error, outcome.output], ["interrupted", "tool_outcome_unknown", null]);
  assert(store.tools.hasUnknownCalls(run.id));
  finished.resolve();
  started = Promise.withResolvers();
  finished = Promise.withResolvers();

  const schedule = await admin.createSchedule({ botId: bot.id, name: "Report", instruction: "Publish the report",
    startAtLocal: "2099-01-01T08:00", timeZone: "UTC", cadence: "daily" });
  const { runId } = await admin.runScheduleNow(schedule.id, "scheduled-write");
  const scheduledApproval = await pending(admin, runId, "approval");
  await admin.resolveAction(scheduledApproval.id, { decision: "approve" });
  await started.promise;
  const cancelled = await admin.cancelRun(runId);
  assert.deepEqual([cancelled.state, cancelled.error, cancelled.output], ["interrupted", "tool_outcome_unknown", null]);
  assert.deepEqual(await admin.cancelRun(runId), cancelled);
  assert(store.tools.hasUnknownCalls(runId));
  finished.resolve();
  for await (const event of admin.events(runId, 0, AbortSignal.timeout(4_000))) {
    if (event.state !== "interrupted") continue;
    assert.deepEqual([event.error, event.failureStage], ["tool_outcome_unknown", "tool"]);
    break;
  }
  const [history] = await admin.scheduleHistory(schedule.id);
  assert.deepEqual([history.runId, history.runState, history.runError, history.failureStage, history.canRetry],
    [runId, "interrupted", "tool_outcome_unknown", "tool", undefined]);
  assert.deepEqual((await admin.runSummary(runId)).failureStage, "tool");
  await assert.rejects(admin.retryAutomation(runId, "unsafe-retry"), { status: 409, code: "automation_retry_unavailable" });
  assert.deepEqual(await admin.getRun(runId), cancelled);
  assert.deepEqual([writes, resumeCount], [2, 0]);
  started = Promise.withResolvers();
  finished = Promise.withResolvers();

  const toolRevocation = await admin.createRun(bot.id, "Disable the tool while writing", randomUUID());
  const toolApproval = await pending(admin, toolRevocation.id, "approval");
  await admin.resolveAction(toolApproval.id, { decision: "approve" });
  const toolSignal = await started.promise;
  await admin.setBotTool(bot.id, "post_report", false);
  assert.equal(toolSignal.aborted, true);
  const revoked = await admin.getRun(toolRevocation.id);
  assert.deepEqual([revoked.state, revoked.error, revoked.output], ["interrupted", "tool_outcome_unknown", null]);
  assert(store.tools.hasUnknownCalls(toolRevocation.id));
  finished.resolve();
  await admin.setBotTool(bot.id, "post_report", true);
  assert.deepEqual(await admin.getRun(toolRevocation.id), revoked);
  assert.deepEqual([writes, resumeCount], [3, 0]);
});

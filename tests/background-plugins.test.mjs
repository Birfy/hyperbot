import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { automationPlugins, scheduleRunnerPlugin } from "../packages/automation/dist/index.js";
import { agentServices, automationServices, KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { executionPlugin, executionServices, memoryCaptureRunnerPlugin } from "../packages/execution/dist/index.js";
import { ContextBuilder } from "../packages/execution/dist/context.js";
import { ToolRegistry } from "../packages/execution/dist/tools.js";
import { localAdmin } from "../packages/persistence/dist/access.js";
import { FeatureSwitches } from "../packages/persistence/dist/features.js";
import { openSqliteRuntimeStorage, persistenceServices, runtimePersistencePlugin, sqliteScheduleCandidates,
  sqliteScheduleDispatch, sqliteStatePlugins } from "../packages/persistence/dist/index.js";
import { activatePlugins } from "../packages/runtime/dist/index.js";
import { WorkerRuntime } from "../packages/agent-core/dist/index.js";
import { openHyperbot, migrateHyperbotProfile } from "../packages/platform/dist/index.js";
import { runtimeStorageFixture } from "./support/runtime-storage.mjs";
import { modelReply } from "./support/openai.mjs";
import { start, stop } from "./support/process.mjs";

test("runtime schedule and memory runners operate without HTTP and recover authorized work after disposal", { timeout: 12_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-background-plugins-"));
  const path = join(directory, "runs.sqlite");
  const memory = "I always prefer numbered steps for setup instructions.";
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const reports = [];
  let host;
  let extractionAttempts = 0;
  let now = Date.parse("2027-01-07T00:00:00Z");
  t.after(async () => {
    release.resolve([memory]);
    await host?.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function open(paused) {
    host = await activatePlugins([
      ...sqliteStatePlugins, runtimePersistencePlugin(path, new FeatureSwitches()), sqliteScheduleCandidates, sqliteScheduleDispatch,
      ...automationPlugins({ schedules: true }), scheduleRunnerPlugin, memoryCaptureRunnerPlugin,
      { id: "standalone-test-extractor", version: "1", provides: [agentServices.memoryCapture], activate(context) {
        context.provide(agentServices.memoryCapture, { id: "standalone-fixture", version: "1",
          async extract(message, signal) {
            extractionAttempts++;
            if (paused) { entered.resolve(signal); return release.promise; }
            return [message, "I always prefer ungrounded information."];
          },
        });
      } },
    ], [automationServices.scheduleRunner, executionServices.memoryCaptureRunner], "required");
    const store = host.require(persistenceServices.store);
    const capture = host.require(executionServices.memoryCaptureRunner)({ report: (id) => reports.push(id) });
    const woken = Promise.withResolvers();
    const schedule = host.require(automationServices.scheduleRunner)({ clock: () => now, interval: 10,
      wake: () => woken.resolve(), report: (error) => reports.push(error) });
    return { store, capture, schedule, woken };
  }

  const before = await open(true);
  const bot = before.store.createBot("Stand-alone Runner", "Use the configured instructions.");
  const conversation = before.store.createConversation(bot.id, localAdmin.userId);
  before.store.setMemoryCapture(bot.id, true);
  const { run } = before.store.enqueue(bot.id, conversation.id, memory, randomUUID(), localAdmin);
  const claimed = before.store.claim();
  assert.equal(claimed.id, run.id);
  before.capture.start();
  before.store.finish(run.id, "succeeded", "Acknowledged.", null);
  before.store.releaseRunLease(claimed);
  const inflight = await entered.promise;
  const spec = { botId: bot.id, name: "Runner", instruction: "Follow up", startAtLocal: "2027-01-07T00:01", timeZone: "UTC", cadence: "once" };
  const scheduled = before.store.schedules.register(spec, localAdmin, now).schedule;
  before.schedule.start();
  before.schedule.start();
  now = Date.parse(scheduled.nextRunAt);
  await before.woken.promise;
  assert.equal(before.store.scheduleHistory(scheduled.id, localAdmin).length, 1);
  const scheduledRun = before.store.scheduleHistory(scheduled.id, localAdmin)[0].runId;

  await host.close();
  assert(inflight.aborted);
  release.resolve([memory]);
  const after = await open(false);
  after.schedule.start();
  after.capture.start();
  const deadline = AbortSignal.timeout(3_000);
  while (!after.store.listMemories(bot.id).length) await sleep(15, undefined, { signal: deadline });
  const saved = after.store.listMemories(bot.id);
  assert.deepEqual(saved.map(({ text }) => text), [memory]);
  assert.equal(saved[0].createdFrom.runId, run.id);
  assert.equal(extractionAttempts, 2);
  assert.equal(after.store.getRun(scheduledRun).state, "queued");
  assert.equal(after.store.scheduleHistory(scheduled.id, localAdmin).length, 1);
  assert.deepEqual(reports, []);
});

test("the execution plugin recovers an undispatched run and drains its queue without HTTP", { timeout: 12_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-execution-queue-"));
  const path = join(directory, "runs.sqlite");
  const open = () => activatePlugins([
    ...sqliteStatePlugins, runtimePersistencePlugin(path, new FeatureSwitches()), executionPlugin,
  ], [executionServices.queue], "required");
  let host = await open();
  t.after(async () => {
    await host.close();
    await rm(directory, { recursive: true, force: true });
  });
  let store = host.require(persistenceServices.store);
  const bot = store.createBot("Queue recovery", "Complete the task.");
  const { run } = store.enqueue(bot.id, null, "Finish this once.", randomUUID());
  assert.equal(store.claim().id, run.id);
  await host.close();

  host = await open();
  store = host.require(persistenceServices.store);
  assert.equal(store.getRun(run.id).state, "running");
  const executed = [];
  const queue = host.require(executionServices.queue)(store, {
    async execute({ runId }) {
      executed.push(runId);
      return { protocol: 1, runId, output: "Finished." };
    },
  }, new ContextBuilder(new RecentTurns(4_000)), undefined, new KeywordMemories(),
  (error) => assert.fail(String(error)), new ToolRegistry([]), host.require(persistenceServices.artifacts));
  queue.start();
  queue.start();
  const deadline = AbortSignal.timeout(3_000);
  while (store.getRun(run.id).state !== "succeeded") await sleep(15, undefined, { signal: deadline });
  assert.equal(store.getRun(run.id).output, "Finished.");
  await host.close();
  assert.deepEqual(executed, [run.id]);
});

test("profile storage replacement owns migration without initializing the configured path as SQLite", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-storage-provider-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = join(directory, "runtime.sqlite");
  const paths = [];
  await assert.rejects(migrateHyperbotProfile({ database, plugins: [runtimeStorageFixture(async () => {
    throw new Error("Provider startup failed");
  })] }), /Provider startup failed/);
  await migrateHyperbotProfile({ database, plugins: [runtimeStorageFixture((options) => {
    paths.push(options.path);
    return openSqliteRuntimeStorage({ ...options, path: ":memory:" });
  })] });
  assert.deepEqual(paths, [database]);
  await assert.rejects(access(database), { code: "ENOENT" });
});

test("embedded PersistentAgent resumes a paused tool after replacing the runtime store", { timeout: 45_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-native-channel-"));
  const database = join(directory, "runs.sqlite");
  const model = createServer(async (request, response) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    const last = body.messages.at(-1);
    const message = last.role === "tool" && last.content.includes("Markdown")
      ? { role: "assistant", content: "Markdown confirmed." }
      : { role: "assistant", content: null, tool_calls: [{
        id: "format", type: "function", function: { name: "ask_user",
          arguments: JSON.stringify({ question: "Which format?", options: ["Text", "Markdown"] }) },
      }] };
    modelReply(response, body, message, { id: randomUUID(), model: "embedded-fixture" });
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  let embedded, worker, callback, resumedCallback;
  const issues = [];
  t.after(async () => {
    await embedded?.close();
    if (worker) await stop(worker.child);
    await new Promise((resolve) => model.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const workerToken = randomUUID();
  async function open(storagePlugins = []) {
    worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
      HYPERBOT_WORKER_PORT: "0", HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_MODEL: "embedded-fixture",
      HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, HYPERBOT_MODEL_KEY: "fixture",
    }, "Hyperbot worker listening at ");
    const runtime = new WorkerRuntime(new URL(worker.address), workerToken);
    const execute = runtime.execute.bind(runtime);
    runtime.execute = (request, target) => {
      callback = request.agentHost;
      return execute(request, target);
    };
    const resume = runtime.resume.bind(runtime);
    runtime.resume = (runId, continuation, replies, target) => {
      resumedCallback = target.nativeResume.agentHost;
      return resume(runId, continuation, replies, target);
    };
    embedded = await openHyperbot({ database, profile: "minimal", worker: { url: worker.address, token: workerToken }, plugins: [
      { id: "agent-core", version: "1", provides: [agentServices.runtime], activate(host) { host.provide(agentServices.runtime, runtime); } },
      ...storagePlugins,
    ] }, { queueError: (error) => issues.push(error) });
  }
  await open();
  const bot = embedded.store.createBot("Embedded native Bot", "Ask for the format, then confirm it.");
  embedded.store.setBotTool(bot.id, "ask_user", true);
  const { run } = embedded.store.enqueue(bot.id, null, "Confirm the chosen format.", randomUUID());
  embedded.queue.wake();
  const deadline = AbortSignal.timeout(10_000);
  while (embedded.store.getRun(run.id).state !== "waiting_user") await sleep(20, undefined, { signal: deadline });
  assert.equal(new URL(callback.url).hostname, "127.0.0.1");
  assert.equal((await fetch(callback.url, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${workerToken}` }, body: "{}",
  })).status, 401);
  assert.equal((await fetch(callback.url, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: " ".repeat(1_600_001),
  })).status, 413);
  await embedded.close();
  await stop(worker.child);
  await open([runtimeStorageFixture()]);
  assert.equal(Object.getPrototypeOf(embedded.store), null);
  const [action] = embedded.store.actions.pending(localAdmin.userId, Date.now(), (id) => embedded.store.canExecute(id), run.id);
  assert.equal(action.status, "pending");
  embedded.store.resolveAction(action, { decision: "answer", text: "Markdown" }, { id: localAdmin.userId });
  embedded.queue.wake();
  const resumeDeadline = AbortSignal.timeout(10_000);
  while (embedded.store.getRun(run.id).state !== "succeeded") await sleep(20, undefined, { signal: resumeDeadline });
  assert.equal(embedded.store.getRun(run.id).output, "Markdown confirmed.");
  assert.notEqual(resumedCallback.token, callback.token);
  assert.equal((await fetch(resumedCallback.url, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${callback.token}` }, body: "{}",
  })).status, 401);
  assert.deepEqual(issues, []);
});

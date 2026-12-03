import assert from "node:assert/strict";
import { modelReply } from "./support/openai.mjs";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { localOwnerId } from "../packages/persistence/dist/access.js";
import { createDesktopTestApi } from "./support/computer-lifecycle.mjs";
import { ComputerManager, computerManagerPlugin, computerServices } from "../packages/execution/dist/computers.js";
import { DesktopTransportUnavailable } from "../packages/computer-protocol/dist/index.js";
import { WorkerRuntime } from "../packages/agent-core/dist/index.js";
import { Store } from "../packages/persistence/dist/store.js";
import { FeatureSwitches } from "../packages/persistence/dist/features.js";
import { persistenceServices, runtimePersistencePlugin, sqliteStatePlugins } from "../packages/persistence/dist/index.js";
import { KeywordMemories, platformServices, RecentTurns } from "../packages/core/dist/index.js";
import { activatePlugins } from "../packages/runtime/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { start, stop } from "./support/process.mjs";

const ownerToken = "desktop-ci-owner-token";
const workerToken = "desktop-test-worker-token-ci";
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKz0AAAAASUVORK5CYII=";

class FixtureDesktop {
  width = 1024;
  height = 768;
  live = new Set();
  inputByDesktop = new Map();
  screens = [];
  cleared = [];
  async running() { return [...this.live]; }
  async start(id) { this.live.add(id); }
  async stop(id) { this.live.delete(id); }
  async snapshot(id) {
    assert(this.live.has(id));
    this.screens.push(id);
    return Buffer.from(png, "base64");
  }
  async input(id, input) {
    assert(this.live.has(id));
    this.inputByDesktop.set(id, [...(this.inputByDesktop.get(id) ?? []), input]);
  }
  async clearClipboard(id) { this.cleared.push(id); }
}

test("the Computer plugin manages isolated desktops and recovers an unavailable backend without HTTP", { timeout: 10_000 }, async (t) => {
  const backend = new FixtureDesktop();
  const running = backend.running.bind(backend);
  let connected = false;
  backend.running = async () => {
    if (!connected) throw new DesktopTransportUnavailable("Offline fixture");
    return running();
  };
  const host = await activatePlugins([
    ...sqliteStatePlugins, runtimePersistencePlugin(":memory:", new FeatureSwitches()),
    computerManagerPlugin({ external: new Set(), idleMs: 500 }),
    { id: "standalone-desktop", version: "1", provides: [platformServices.computerBackend], activate(context) {
      context.provide(platformServices.computerBackend, { backend });
    } },
  ], [computerServices.manager], "required");
  t.after(() => host.close());
  const computers = host.require(computerServices.manager);
  assert.equal(computers.available, false);
  connected = true;
  const deadline = AbortSignal.timeout(4_000);
  while (!computers.available) await sleep(15, undefined, { signal: deadline });
  const store = host.require(persistenceServices.store);
  const first = store.computer(store.createBot("First desktop", "Use your own desktop.").id);
  const second = store.computer(store.createBot("Second desktop", "Use your own desktop.").id);
  assert.notEqual(first.id, second.id);
  await Promise.all([computers.wake(first), computers.wake(second)]);
  assert.deepEqual(backend.live, new Set([first.id, second.id]));
  while (backend.live.size) await sleep(15, undefined, { signal: deadline });
  assert.equal(computers.describe(first).state, "sleeping");
  assert.equal(computers.describe(second).state, "sleeping");
  await computers.wake(first);
  await host.close();
  await sleep(550);
  assert.deepEqual(backend.live, new Set([first.id]));
});

async function host(t, runtime, options) {
  const store = new Store(":memory:");
  const backend = options?.backend ?? new FixtureDesktop();
  const computers = new ComputerManager(store, backend, options?.limit, options?.idleMs, options?.clock);
  const app = await createDesktopTestApi({ store, computers, runtime, token: ownerToken, memories: store,
    compressor: new RecentTurns(), retriever: new KeywordMemories(),
    maxActiveRuns: options?.maxActiveRuns });
  t.after(() => app.close());
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  return { backend, address, store, computers, client: new HyperbotClient(address, ownerToken) };
}

async function pendingAction(client, id, kind = "takeover") {
  const signal = AbortSignal.timeout(10_000);
  while (!signal.aborted) {
    const action = (await client.listActions(id)).find((action) => action.kind === kind);
    if (action) return action;
    const { state, error } = await client.getRun(id);
    assert(!["failed", "interrupted", "cancelled", "succeeded"].includes(state), `Run reached ${state}: ${error}`);
    await sleep(35, undefined, { signal });
  }
}

test("lost browser navigation receipts reconcile by observation without replaying input", async (t) => {
  const url = "https://example.test/article";
  const tab = { tab_id: "a".repeat(32), url };
  const calls = [];
  let visible = true;
  const backend = new FixtureDesktop();
  backend.browser = async (_id, action) => {
    calls.push(action.operation);
    if (action.operation === "tabs") return JSON.stringify(visible ? [tab] : []);
    throw new Error("Receipt lost");
  };
  backend.input = async (_id, input) => { calls.push(input.type); throw new Error("Receipt lost"); };
  const runtime = {
    async execute(request) {
      const legacy = request.input === "open_url";
      const operation = request.input === "click" ? "click" : "open";
      const parameters = legacy ? { type: "open_url", url } : operation === "open" ? { operation, url }
        : { operation, tab_id: tab.tab_id, expected_url: url, role: "link", name: "Article" };
      return { protocol: 1, runId: request.runId, continuation: "inspect-result", tools: [{
        name: legacy ? "computer_input" : "computer_browser_input", interruptId: "navigation", callId: "attempt", parameters,
      }] };
    },
    async resume(runId, _continuation, replies) {
      return { protocol: 1, runId, output: replies[0].content };
    },
  };
  const { client } = await host(t, runtime, { backend });
  const bot = await client.createBot("Navigation", "Use the assigned desktop.");
  for (const name of ["computer_browser_input", "computer_input"]) await client.setBotTool(bot.id, name, true);
  async function run(label) {
    const run = await client.createRun(bot.id, label, randomUUID());
    return client.waitForRun(run.id, undefined, AbortSignal.timeout(6000));
  }
  const observed = JSON.parse((await run("open")).output);
  assert.equal(observed.status, "navigation_unconfirmed");
  assert.equal(observed.observed_tab_id, tab.tab_id);
  visible = false;
  const missing = JSON.parse((await run("no matching tab")).output);
  assert.equal(missing.status, "navigation_unconfirmed");
  assert.equal(missing.observed_tab_id, undefined);
  assert.equal(JSON.parse((await run("open_url")).output).status, "navigation_unconfirmed");
  assert.equal((await run("click")).error, "tool_outcome_unknown");
  assert.deepEqual(calls, ["open", "tabs", "open", "tabs", "open_url", "click"]);
});

test("desktop contention parks the original tool without holding a model slot or repeating input", { timeout: 20_000 }, async (t) => {
  const modelCalls = [];
  const resumes = [];
  const input = { type: "move", x: 42, y: 12 };
  const runtime = {
    async execute(request) {
      modelCalls.push(request.runId);
      if (request.input === "plain task") return { protocol: 1, runId: request.runId, output: "Text work finished" };
      assert(request.tools.some(({ name }) => name === "computer_input"));
      return { protocol: 1, runId: request.runId, continuation: "desktop-move", tools: [{
        name: "computer_input", interruptId: "mouse", callId: "move-once", parameters: input,
      }] };
    },
    async resume(runId, _continuation, replies) {
      resumes.push(runId);
      assert.equal(replies[0].ok, true);
      return { protocol: 1, runId, output: "Desktop work finished" };
    },
  };
  const { backend, store, client } = await host(t, runtime, { limit: 1, maxActiveRuns: 1 });
  const owner = await client.createBot("Held desktop", "Wait for the human.");
  const waiter = await client.createBot("Waiting desktop", "Use this Bot's own desktop.");
  const text = await client.createBot("Text bot", "Write the requested reply.");
  const waitingComputer = await client.botComputer(waiter.id);
  const lease = await client.takeOverComputer(owner.id);
  await client.setBotTool(waiter.id, "computer_input", true);

  async function waitingRun(label) {
    const run = await client.createRun(waiter.id, label, randomUUID());
    const signal = AbortSignal.timeout(5_000);
    for (;;) {
      const current = await client.getRun(run.id);
      if (current.state === "waiting_computer") return run;
      assert(["queued", "running"].includes(current.state), current.error ?? current.state);
      await sleep(25, undefined, { signal });
    }
  }
  const cancelled = await waitingRun("Cancel the stalled desktop task");
  const firstCall = store.tools.calls(store.tools.pause(cancelled.id))[0];
  assert.equal(firstCall.status, "ready");
  assert.equal((await client.health()).queue.waitingComputer, 1);
  const unrelated = await client.createRun(text.id, "plain task", randomUUID());
  const finish = (run) => client.waitForRun(run.id, undefined, AbortSignal.timeout(6_000));
  assert.equal((await finish(unrelated)).output, "Text work finished");
  assert.deepEqual(await backend.running(), [lease.computerId]);
  assert.equal(backend.inputByDesktop.size, 0);
  assert.equal((await client.cancelRun(cancelled.id)).state, "cancelled");

  const resumed = await waitingRun("Complete after the slot frees up");
  assert.equal(store.tools.calls(store.tools.pause(resumed.id))[0].status, "ready");
  await client.returnComputer(owner.id, lease.token);
  assert.equal((await finish(resumed)).output, "Desktop work finished");
  assert.deepEqual(await backend.running(), [waitingComputer.id]);
  assert.deepEqual([...backend.inputByDesktop], [[waitingComputer.id, [input]]]);
  assert.deepEqual(modelCalls, [cancelled.id, unrelated.id, resumed.id]);
  assert.deepEqual(resumes, [resumed.id]);
  assert.deepEqual((await Array.fromAsync(client.events(resumed.id))).map(({ state }) => state),
    ["queued", "running", "waiting_computer", "running", "succeeded"]);
  assert.equal((await client.getRun(cancelled.id)).state, "cancelled");

  await client.sleepComputer(waiter.id);
  const start = backend.start.bind(backend);
  let unavailable = true;
  backend.start = async (id) => {
    if (id === waitingComputer.id && unavailable) throw new DesktopTransportUnavailable("Fixture disconnected during wake");
    await start(id);
  };
  const delayed = await waitingRun("Wait for the backend to reconnect");
  const [pending] = store.tools.calls(store.tools.pause(delayed.id));
  assert.deepEqual([pending.name, pending.status], ["computer_input", "ready"]);
  assert.deepEqual(resumes, [resumed.id]);
  assert.deepEqual(backend.inputByDesktop.get(waitingComputer.id), [input]);
  const whileOffline = await client.createRun(text.id, "plain task", randomUUID());
  assert.equal((await finish(whileOffline)).output, "Text work finished");
  unavailable = false;
  assert.equal((await finish(delayed)).output, "Desktop work finished");
  assert.deepEqual(modelCalls.slice(-2), [delayed.id, whileOffline.id]);
  assert.deepEqual(resumes, [resumed.id, delayed.id]);
  assert.deepEqual(backend.inputByDesktop.get(waitingComputer.id), [input, input]);
});

test("DeepSeek V4 Flash resumes the same desktop after restart and invalidates pending work after a backend switch", { timeout: 50_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-text-desktop-"));
  const database = join(directory, "hyperbot.sqlite");
  let app;
  const move = { type: "move", x: 20, y: 30 };
  const approval = { type: "text", text: "Operator verified" };
  const requests = [];
  class TextDesktop extends FixtureDesktop {
    exported = [];
    offline = false;
    async running() {
      if (this.offline) throw new DesktopTransportUnavailable("Fixture desktop is temporarily unavailable");
      return super.running();
    }
    async readWindow(id) {
      assert(this.live.has(id));
      return `Active window: ${this.inputByDesktop.get(id)?.at(-1)?.text}`;
    }
    async exportFile(id, path) {
      assert(this.live.has(id));
      this.exported.push({ id, path });
      return Buffer.from("Current backend report.");
    }
  }
  const backend = new TextDesktop();
  const modelName = "deepseek-v4-flash";
  const model = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push(body);
    const results = new Map(body.messages.filter(({ role }) => role === "tool")
      .map(({ tool_call_id, content }) => [tool_call_id, content]));
    const call = (id, name, parameters) => ({ role: "assistant", content: null, tool_calls: [{
      id, type: "function", function: { name, arguments: JSON.stringify(parameters) },
    }] });
    let message;
    const exportReport = body.messages.some(({ role, content }) => role === "user" && typeof content === "string"
      && content.includes("Export the desktop report"));
    if (exportReport) {
      message = results.has("export") ? { role: "assistant", content: "Report exported." }
        : call("export", "computer_export_file", { path: "Downloads/report.txt" });
    } else if (!results.has("move")) message = call("move", "computer_input", move);
    else if (!results.has("takeover")) message = call("takeover", "computer_request_takeover", { reason: "Verify the window." });
    else if (!results.has("read")) message = call("read", "computer_read_window", {});
    else message = { role: "assistant", content: String(results.get("read")) };
    modelReply(response, body, message, { id: `desktop-text-${requests.length}`, model: modelName });
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await app?.close();
    await new Promise((resolve) => model.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const newWorker = () => start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0",
    HYPERBOT_MODEL: modelName, HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, HYPERBOT_MODEL_KEY: "fixture",
    HYPERBOT_MODEL_ACCEPTS_IMAGES: "0",
  }, "Hyperbot worker listening at ");
  async function newHost(worker, computerBackend = backend, revision = "desktop-v1") {
    const store = new Store(database);
    const runtime = new WorkerRuntime(new URL(worker.address), workerToken);
    app = await createDesktopTestApi({ store, computers: new ComputerManager(store, computerBackend, 2, 600_000, Date.now, revision),
      runtime, token: ownerToken, memories: store,
      compressor: new RecentTurns(), retriever: new KeywordMemories() });
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    return { store, client: new HyperbotClient(address, ownerToken) };
  }

  const firstWorker = await newWorker();
  const first = await newHost(firstWorker);
  const bot = await first.client.createBot("Desktop reviewer", "Follow the operator's instructions.");
  for (const name of ["computer_view", "computer_input", "computer_request_takeover", "computer_read_window"]) {
    await first.client.setBotTool(bot.id, name, true);
  }
  const run = await first.client.createRun(bot.id, "Verify the desktop", randomUUID());
  const action = await pendingAction(first.client, run.id);
  const checkpoint = first.store.tools.pause(run.id).nativeExecutionId;
  assert(checkpoint);
  const oldLease = await first.client.takeOverComputer(bot.id, { actionId: action.id });
  const computerId = oldLease.computerId;
  assert.deepEqual(backend.inputByDesktop.get(computerId), [move]);
  const requestsBeforeRestart = requests.length;
  await app.close();
  app = undefined;
  await stop(firstWorker.child);

  const secondWorker = await newWorker();
  const { store, client } = await newHost(secondWorker);
  assert.equal(store.tools.pause(run.id).nativeExecutionId, checkpoint);
  const computer = await client.botComputer(bot.id);
  assert.deepEqual([computer.id, computer.state, computer.runId], [computerId, "agent", run.id]);
  assert.equal((await pendingAction(client, run.id)).id, action.id);
  await assert.rejects(client.takeOverComputer(bot.id), { status: 409, code: "computer_reserved_for_run" });
  await assert.rejects(client.sendComputerInput(bot.id, oldLease.token, approval), { status: 409, code: "computer_lease_invalid" });
  assert.equal(requests.length, requestsBeforeRestart);

  const lease = await client.takeOverComputer(bot.id, { actionId: action.id });
  await client.sendComputerInput(bot.id, lease.token, approval);
  await client.returnComputer(bot.id, lease.token);
  const final = await client.waitForRun(run.id, undefined, AbortSignal.timeout(12_000));
  assert.equal(final.output, "Active window: Operator verified", secondWorker.diagnostics());
  assert.deepEqual(backend.inputByDesktop.get(computerId), [move, approval]);
  assert.deepEqual(backend.screens, []);
  assert(requests.every((body) => body.model === modelName && !body.tools?.some(({ function: tool }) => tool.name === "computer_view")));
  assert(requests.slice(requestsBeforeRestart).some((body) => body.messages.some(({ role, content }) => role === "tool"
    && typeof content === "string" && content.includes("The user handed the computer back") && content.includes("computer_read_window"))));
  assert.equal((await client.botComputer(bot.id)).runId, null);

  await client.setBotTool(bot.id, "computer_export_file", true);
  const offlineRun = await client.createRun(bot.id, "Export the desktop report", randomUUID());
  const offlineApproval = await pendingAction(client, offlineRun.id, "approval");
  await app.close();
  app = undefined;
  backend.offline = true;
  const reconnected = await newHost(secondWorker);
  assert.equal((await pendingAction(reconnected.client, offlineRun.id, "approval")).id, offlineApproval.id);
  await reconnected.client.resolveAction(offlineApproval.id, { decision: "approve" });
  const wait = AbortSignal.timeout(6_000);
  while ((await reconnected.client.getRun(offlineRun.id)).state !== "waiting_computer") await sleep(25, undefined, { signal: wait });
  assert.deepEqual(backend.exported, []);
  backend.offline = false;
  assert.equal((await reconnected.client.waitForRun(offlineRun.id, undefined, AbortSignal.timeout(10_000))).output, "Report exported.");
  assert.deepEqual(backend.exported, [{ id: computerId, path: "Downloads/report.txt" }]);

  const waiting = await reconnected.client.createRun(bot.id, "Export the desktop report", randomUUID());
  const oldApproval = await pendingAction(reconnected.client, waiting.id, "approval");
  assert(reconnected.store.desktopRevision(waiting.id));
  const beforeSwitch = requests.length;
  await app.close();
  app = undefined;

  const replacement = new TextDesktop();
  const replaced = await newHost(secondWorker, replacement, "desktop-v2");
  const interrupted = await replaced.client.getRun(waiting.id);
  assert.deepEqual([interrupted.state, interrupted.error], ["interrupted", "computer_backend_changed"]);
  assert.equal((await replaced.client.runSummary(waiting.id)).failureStage, "tool");
  assert.deepEqual(await replaced.client.listActions(waiting.id), []);
  await assert.rejects(replaced.client.resolveAction(oldApproval.id, { decision: "approve" }), { status: 409 });
  assert.equal((await replaced.client.botComputer(bot.id)).id, computerId);
  assert.equal(requests.length, beforeSwitch);
  assert.deepEqual(replacement.exported, []);

  const newLease = await replaced.client.takeOverComputer(bot.id);
  await replaced.client.returnComputer(bot.id, lease.token);
  await assert.rejects(replaced.client.sendComputerInput(bot.id, lease.token, move),
    { status: 409, code: "computer_lease_invalid" });
  await replaced.client.sendComputerInput(bot.id, newLease.token, move);
  await replaced.client.returnComputer(bot.id, newLease.token);
  assert.deepEqual(replacement.inputByDesktop.get(computerId), [move]);

  const fresh = await replaced.client.createRun(bot.id, "Export the desktop report", randomUUID());
  const freshApproval = await pendingAction(replaced.client, fresh.id, "approval");
  await replaced.client.resolveAction(freshApproval.id, { decision: "approve" });
  assert.equal((await replaced.client.waitForRun(fresh.id, undefined, AbortSignal.timeout(10_000))).output, "Report exported.");
  assert.deepEqual(replacement.exported, [{ id: computerId, path: "Downloads/report.txt" }]);
  assert.deepEqual(backend.exported, [{ id: computerId, path: "Downloads/report.txt" }]);
  const [file] = await replaced.client.listArtifacts(fresh.id);
  assert.equal(await (await replaced.client.downloadArtifact(file.id)).text(), "Current backend report.");
});

test("desktop recovery ignores stale frames and failures from a retired host connection", { timeout: 12_000 }, async (t) => {
  for (const oldResponse of ["failed request", "late frame"]) {
    await t.test(oldResponse, async (scenario) => {
      const runtime = { execute: async () => { assert.fail("Unexpected model call"); } };
      const { backend, client } = await host(scenario, runtime);
      const first = await client.createBot("First desk", "Use the first computer");
      const second = await client.createBot("Second desk", "Use the second computer");
      const oldFirst = await client.takeOverComputer(first.id);
      const oldSecond = await client.takeOverComputer(second.id);
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      const snapshot = backend.snapshot.bind(backend);
      let disconnect = true;
      backend.snapshot = async (id) => {
        if (id === oldFirst.computerId) {
          entered.resolve();
          await release.promise;
          if (oldResponse === "failed request") throw new DesktopTransportUnavailable("Delayed transport failure");
        }
        if (id === oldSecond.computerId && disconnect) {
          disconnect = false;
          throw new DesktopTransportUnavailable("Host generation changed");
        }
        return snapshot(id);
      };
      const staleFrame = assert.rejects(client.computerFrame(first.id), { status: 503, code: "computer_frame_unavailable" });
      const move = { type: "move", x: 22, y: 34 };
      try {
        await entered.promise;
        await assert.rejects(client.computerFrame(second.id), { status: 503, code: "computer_frame_unavailable" });
        assert.equal((await client.wakeComputer(second.id)).id, oldSecond.computerId);
        const current = await client.takeOverComputer(second.id);
        release.resolve();
        await staleFrame;

        assert.equal((await client.botComputer(first.id)).state, "ready");
        await assert.rejects(client.sendComputerInput(first.id, oldFirst.token, move), { status: 409, code: "computer_lease_invalid" });
        await assert.rejects(client.sendComputerInput(second.id, oldSecond.token, move), { status: 409, code: "computer_lease_invalid" });
        await client.sendComputerInput(second.id, current.token, move);
        assert.equal((await client.botComputer(second.id)).state, "takeover");
        assert.deepEqual(backend.inputByDesktop.get(current.computerId), [move]);
      } finally {
        release.resolve();
        await staleFrame.catch(() => {});
      }
    });
  }
});

test("computer API isolates Bot desktops and enforces owner, app, capacity and lease expiry", { timeout: 20_000 }, async (t) => {
  let now = Date.now();
  const runtime = { execute: async () => { assert.fail("Unexpected model call"); } };
  const { backend, client, address } = await host(t, runtime, { limit: 2, clock: () => now });
  const [first, second, third] = await Promise.all(["Scout", "Writer", "Editor"].map((name) => client.createBot(name, "Do tasks")));
  const [a, b, c] = await Promise.all([first, second, third].map(({ id }) => client.botComputer(id)));
  assert.equal(new Set([a.id, b.id, c.id]).size, 3);
  assert.equal(a.state, "sleeping");
  assert.equal((await client.botComputer(first.id)).id, a.id);

  const app = await client.createApplication("Desktop viewer", ["computers"]);
  const user = await client.createUser("Other owner");
  const other = new HyperbotClient(address, await client.issueAppCredential(app.id, user.id));
  await assert.rejects(other.wakeComputer(first.id), { status: 404 });
  const sameUser = new HyperbotClient(address, await client.issueAppCredential(app.id, localOwnerId));

  const [leaseA, leaseB] = await Promise.all([client.takeOverComputer(first.id), client.takeOverComputer(second.id)]);
  assert.deepEqual(backend.live, new Set([a.id, b.id]));
  assert.equal((await client.botComputer(first.id)).state, "takeover");
  await assert.rejects(client.wakeComputer(third.id), { status: 429 });
  await assert.rejects(client.sleepComputer(first.id), { status: 409 });
  await assert.rejects(sameUser.takeOverComputer(first.id), { status: 409 });

  const move = { type: "move", x: 100, y: 150 };
  await assert.rejects(sameUser.sendComputerInput(first.id, leaseA.token, move), { status: 409 });
  await assert.rejects(client.sendComputerInput(second.id, leaseA.token, move), { status: 409 });
  await assert.rejects(client.sendComputerInput(first.id, leaseA.token, { ...move, x: 1024 }), { status: 400 });
  await client.sendComputerInput(first.id, leaseA.token, move);
  assert.deepEqual(backend.inputByDesktop.get(a.id), [move]);
  assert.equal(backend.inputByDesktop.has(b.id), false);
  const frame = await client.computerFrame(first.id);
  assert.equal(frame.headers.get("content-type"), "image/png");
  assert.equal(frame.headers.get("cache-control"), "no-store");
  assert.equal(Buffer.from(await frame.arrayBuffer()).toString("base64"), png);
  await client.returnComputer(second.id, leaseB.token);
  assert.equal((await client.wakeComputer(third.id)).id, c.id);
  assert.deepEqual(backend.live, new Set([a.id, c.id]));

  now += 5 * 60_000;
  assert.equal((await client.botComputer(first.id)).state, "ready");
  await assert.rejects(client.sendComputerInput(first.id, leaseA.token, move), { status: 409 });
  await client.sleepComputer(first.id);
  assert.equal((await client.wakeComputer(first.id)).id, a.id);

  const origin = "https://desktop.example.test";
  await client.setApplicationOrigins(app.id, [origin]);
  const primary = await client.createAppCredential(app.id, localOwnerId, "first instance");
  const backup = await client.createAppCredential(app.id, localOwnerId, "second instance");
  const session = new HyperbotClient(address, primary.token, { origin });
  const successor = new HyperbotClient(address, backup.token, { origin });
  const restricted = await session.takeOverComputer(first.id);
  await assert.rejects(successor.takeOverComputer(first.id), { status: 409, code: "computer_already_leased" });
  await assert.rejects(successor.sendComputerInput(first.id, restricted.token, move), { status: 409, code: "computer_lease_invalid" });
  const entered = Promise.withResolvers();
  const releaseFrame = Promise.withResolvers();
  const snapshot = backend.snapshot.bind(backend);
  backend.snapshot = async (id) => {
    entered.resolve();
    await releaseFrame.promise;
    return snapshot(id);
  };
  const fetching = assert.rejects(session.computerFrame(first.id), { status: 404 });
  try {
    await entered.promise;
    await client.revokeAppCredential(app.id, primary.credential.id);
  } finally { releaseFrame.resolve(); }
  await fetching;
  await assert.rejects(session.sendComputerInput(first.id, restricted.token, move), { status: 401 });
  const replacement = await successor.takeOverComputer(first.id);
  await successor.sendComputerInput(first.id, replacement.token, move);
  const nextOrigin = "https://other-desktop.example.test";
  await client.setApplicationOrigins(app.id, [nextOrigin]);
  const moved = new HyperbotClient(address, backup.token, { origin: nextOrigin });
  await assert.rejects(moved.sendComputerInput(first.id, replacement.token, move), { status: 409, code: "computer_lease_invalid" });
  await moved.takeOverComputer(first.id);
  assert.deepEqual(backend.inputByDesktop.get(a.id), [move, move]);
});

test("a desktop takeover and its input token are bound to a single run attempt", { timeout: 15_000 }, async (t) => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const started = [Promise.withResolvers(), Promise.withResolvers()];
  let calls = 0;
  const runtime = { async execute({ runId }) {
    const index = calls++;
    started[index].resolve();
    if (index === 0) {
      await first.promise;
      throw new Error("Fixture failure before any desktop input");
    }
    await second.promise;
    return { protocol: 1, runId, output: "Finished the retry" };
  } };
  const { backend, client, computers } = await host(t, runtime);
  const bot = await client.createBot("Retry observer", "Perform a desktop task.");
  const schedule = await client.createSchedule({ name: "Desktop run", botId: bot.id, instruction: "Inspect this window.",
    startAtLocal: "2099-03-01T09:00", timeZone: "UTC", cadence: "once" });
  const run = await client.runScheduleNow(schedule.id, randomUUID());
  const deadline = AbortSignal.timeout(5_000);
  const target = { runId: run.runId, expectedAttempt: 0 };
  const frameStarted = Promise.withResolvers();
  const renderFrame = Promise.withResolvers();
  try {
    await started[0].promise;
    const old = await client.takeOverComputer(bot.id, target);
    const snapshot = backend.snapshot.bind(backend);
    backend.snapshot = async (id) => {
      frameStarted.resolve();
      await renderFrame.promise;
      return snapshot(id);
    };
    const frame = client.computerFrame(bot.id);
    await frameStarted.promise;
    const queuedTakeover = Promise.withResolvers();
    const acquire = computers.acquire.bind(computers);
    const acquisition = t.mock.method(computers, "acquire", (...args) => {
      const request = acquire(...args);
      queuedTakeover.resolve();
      return request;
    });
    const staleTakeover = assert.rejects(client.takeOverComputer(bot.id, { runId: target.runId }),
      { status: 409, code: "run_attempt_changed" });
    await queuedTakeover.promise;
    acquisition.mock.restore();
    first.resolve();
    assert.equal((await client.waitForRun(run.runId, undefined, deadline)).state, "failed");
    const key = randomUUID();
    for (;;) {
      try { await client.retryAutomation(run.runId, key, 0); break; }
      catch (error) {
        if (error.code !== "automation_retry_unavailable") throw error;
        await sleep(25, undefined, { signal: deadline });
      }
    }
    await started[1].promise;
    renderFrame.resolve();
    await (await frame).arrayBuffer();
    await staleTakeover;
    const move = { type: "move", x: 12, y: 34 };
    await assert.rejects(client.sendComputerInput(bot.id, old.token, move), { status: 409, code: "computer_lease_invalid" });
    await assert.rejects(client.returnComputer(bot.id, old.token), { status: 409, code: "computer_lease_invalid" });
    await assert.rejects(client.takeOverComputer(bot.id, target), { status: 409, code: "run_attempt_changed" });
    assert.equal(backend.inputByDesktop.size, 0);
    const fresh = await client.takeOverComputer(bot.id, { ...target, expectedAttempt: 1 });
    assert.equal(fresh.runAttempt, 1);
    assert.equal(fresh.computerId, old.computerId);
    await client.sendComputerInput(bot.id, fresh.token, move);
    await client.returnComputer(bot.id, fresh.token);
    assert.deepEqual(backend.inputByDesktop.get(fresh.computerId), [move]);
    second.resolve();
    assert.equal((await client.waitForRun(run.runId, undefined, deadline)).output, "Finished the retry");
  } finally {
    renderFrame.resolve();
    first.resolve();
    second.resolve();
  }
});

test("idle maintenance reclaims a faulted desktop and retries a failed stop", { timeout: 10_000 }, async (t) => {
  let now = Date.now();
  const runtime = { execute: async () => { assert.fail("Unexpected model call"); } };
  const { backend, client } = await host(t, runtime, { idleMs: 500, clock: () => now });
  const faulted = await client.createBot("Faulted desktop", "Use this Bot's own desktop.");
  const occupied = await client.createBot("Held desktop", "Wait for the human.");
  const { id } = await client.wakeComputer(faulted.id);
  const lease = await client.takeOverComputer(occupied.id);
  const snapshot = backend.snapshot.bind(backend);
  backend.snapshot = async (target) => {
    if (target === id) throw new Error("Fixture capture failure");
    return snapshot(target);
  };
  await assert.rejects(client.computerFrame(faulted.id), { status: 503, code: "computer_frame_unavailable" });
  assert.equal((await client.botComputer(faulted.id)).state, "fault");
  assert.deepEqual(backend.live, new Set([id, lease.computerId]));

  const stop = backend.stop.bind(backend);
  const attempts = [];
  backend.stop = async (target) => {
    attempts.push(target);
    if (attempts.length === 1) throw new Error("Fixture stop failure");
    await stop(target);
  };
  now += 501;
  const signal = AbortSignal.timeout(4_000);
  while ((await client.botComputer(faulted.id)).state !== "sleeping" || backend.live.has(id)) {
    await sleep(25, undefined, { signal });
  }
  assert.deepEqual(attempts, [id, id]);
  assert.deepEqual(backend.live, new Set([lease.computerId]));
  await client.sendComputerInput(occupied.id, lease.token, { type: "move", x: 12, y: 34 });
  backend.snapshot = snapshot;
  assert.equal((await client.wakeComputer(faulted.id)).id, id);
  assert.equal((await client.computerFrame(faulted.id)).status, 200);
});

test("revoking a takeover credential, disconnecting or stopping the host cancels pending desktop input", { timeout: 20_000 }, async (t) => {
  const runtime = { execute: async () => { assert.fail("Unexpected model call"); } };
  const { backend, address, client, computers } = await host(t, runtime);
  const bot = await client.createBot("Controlled desktop", "Wait for the human.");
  const { id: computerId } = await client.botComputer(bot.id);
  const app = await client.createApplication("Desktop client", ["computers"]);
  const [primary, backup] = await Promise.all(["First", "Second"].map((label) => client.createAppCredential(app.id, localOwnerId, label)));
  const first = new HyperbotClient(address, primary.token);
  const second = new HyperbotClient(address, backup.token);
  const move = { type: "move", x: 230, y: 170 };
  const applyInput = backend.input.bind(backend);
  function delayNextInput() {
    const entered = Promise.withResolvers();
    const stopped = Promise.withResolvers();
    backend.input = async (id, input, signal) => {
      backend.input = applyInput;
      entered.resolve();
      try {
        await sleep(2_000, undefined, { signal });
        await applyInput(id, input);
      } finally { stopped.resolve(signal?.aborted); }
    };
    return { entered: entered.promise, stopped: stopped.promise };
  }

  const lease = await first.takeOverComputer(bot.id);
  const revoked = delayNextInput();
  const rejected = assert.rejects(first.sendComputerInput(bot.id, lease.token, move), { status: 409, code: "computer_lease_invalid" });
  await revoked.entered;
  await client.revokeAppCredential(app.id, primary.credential.id);
  await rejected;
  assert.equal(await revoked.stopped, true);

  const nextLease = await second.takeOverComputer(bot.id);
  const disconnected = delayNextInput();
  const abort = new AbortController();
  const request = assert.rejects(second.sendComputerInput(bot.id, nextLease.token, move, abort.signal), { name: "AbortError" });
  await disconnected.entered;
  abort.abort();
  await request;
  assert.equal(await disconnected.stopped, true);

  assert(!backend.inputByDesktop.has(computerId));
  const fresh = await second.takeOverComputer(bot.id);
  await second.sendComputerInput(bot.id, fresh.token, move);
  assert.deepEqual(backend.inputByDesktop.get(computerId), [move]);

  const draining = delayNextInput();
  const interrupted = assert.rejects(second.sendComputerInput(bot.id, fresh.token, move),
    { status: 409, code: "computer_lease_invalid" });
  await draining.entered;
  await computers.close();
  await interrupted;
  assert.equal(await draining.stopped, true);
  await assert.rejects(second.takeOverComputer(bot.id), { status: 404 });
  assert.deepEqual(backend.inputByDesktop.get(computerId), [move]);
});

test("PersistentAgent delivers screenshots and supports exclusive human takeover", { timeout: 40_000 }, async (t) => {
  const messages = [];
  const model = createServer(async (request, response) => {
    const parts = [];
    for await (const part of request) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts));
    const { messages: history } = body;
    messages.push(history);
    const called = history.flatMap(({ tool_calls = [] }) => tool_calls).map(({ id }) => id);
    const askScreen = history.some(({ role, content }) => role === "user" && typeof content === "string"
      && ["Inspect desktop", "Cancel while parked"].some((task) => content.includes(task)));
    let message = { role: "assistant", content: "Completed." };
    if (askScreen && !called.includes("first_view")) {
      message = call("first_view", "computer_view", {});
    } else if (askScreen && !called.includes("takeover")) {
      message = call("takeover", "computer_request_takeover", { reason: "Sign in to the browser." });
    }
    modelReply(response, body, message, {
      id: `chatcmpl-${messages.length}`, model: "computer-fixture", usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
    });
  });
  function call(id, name, args) {
    return { role: "assistant", content: null, tool_calls: [
      { id, type: "function", function: { name, arguments: JSON.stringify(args) } },
    ] };
  }
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => model.close(resolve)));
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0",
    HYPERBOT_MODEL: "computer-fixture", HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, HYPERBOT_MODEL_KEY: "fixture",
    HYPERBOT_MODEL_ACCEPTS_IMAGES: "1",
  }, "Hyperbot worker listening at ");
  const { backend, client, address } = await host(t, new WorkerRuntime(new URL(worker.address), workerToken));
  assert((await client.capabilities()).features.includes("persistent-agent"));
  const bot = await client.createBot("Atlas", "Use the desktop");
  const other = await client.createBot("Scout", "Work independently");
  await client.setBotTool(bot.id, "computer_view", true);
  await client.setBotTool(bot.id, "computer_request_takeover", true);
  const identity = await client.botComputer(bot.id);

  const run = await client.createRun(bot.id, "Inspect desktop", randomUUID());
  const action = await pendingAction(client, run.id).catch((error) => { throw new Error(`${error.message}\n${worker.diagnostics()}`); });
  assert.equal(action.parameters.reason, "Sign in to the browser.");
  assert.deepEqual(backend.screens, [identity.id]);
  assert.ok(JSON.stringify(messages.at(-1)).includes(`data:image/png;base64,${png}`), "screen should reach the model");
  const lease = await client.takeOverComputer(bot.id, { actionId: action.id });
  await assert.rejects(client.resolveAction(action.id, { decision: "answer", text: "Done" }), { status: 409 });
  await assert.rejects(client.takeOverComputer(other.id, { actionId: action.id }), { status: 404 });
  const input = { type: "text", text: "example username" };
  await client.sendComputerInput(bot.id, lease.token, input);
  const independent = await client.createRun(other.id, "Continue in parallel", randomUUID());
  assert.equal((await client.waitForRun(independent.id, undefined, AbortSignal.timeout(8_000))).output, "Completed.");
  assert.equal((await client.getRun(run.id)).state, "waiting_user");
  await client.returnComputer(bot.id, lease.token);
  assert.equal((await client.waitForRun(run.id, undefined, AbortSignal.timeout(8_000))).output, "Completed.");
  await client.returnComputer(bot.id, lease.token);
  await assert.rejects(client.sendComputerInput(bot.id, lease.token, input), { status: 409, code: "computer_lease_invalid" });
  const resolutions = await Array.fromAsync(client.events(run.id));
  assert.equal(resolutions.filter(({ type }) => type === "action.resolved").length, 1);
  assert.deepEqual(backend.screens, [identity.id, identity.id]);
  assert.deepEqual(backend.inputByDesktop.get(identity.id), [input]);
  assert.deepEqual(backend.cleared, [identity.id]);
  assert.ok(JSON.stringify(messages.at(-1)).includes("The user handed the computer back"));
  assert.ok(JSON.stringify(messages.at(-1)).includes(`data:image/png;base64,${png}`), "handback screen should reach the model");

  const noPreview = await client.createRun(bot.id, "Inspect desktop", randomUUID());
  const noPreviewAction = await pendingAction(client, noPreview.id);
  const noPreviewLease = await client.takeOverComputer(bot.id, { actionId: noPreviewAction.id });
  const capture = backend.snapshot.bind(backend);
  backend.snapshot = async () => { throw new Error("Display capture unavailable"); };
  try {
    await assert.rejects(client.computerFrame(bot.id), { status: 503, code: "computer_frame_unavailable" });
    const status = await client.botComputer(bot.id);
    assert.deepEqual([status.state, status.runId], ["takeover", noPreview.id]);
    await client.returnComputer(bot.id, noPreviewLease.token);
    assert.equal((await client.waitForRun(noPreview.id, undefined, AbortSignal.timeout(8_000))).output, "Completed.");
    const handback = messages.at(-1).find(({ role, tool_call_id }) => role === "tool" && tool_call_id === "takeover");
    assert.equal(typeof handback?.content, "string");
    assert.match(handback.content, /The user handed the computer back.*computer_read_window/);
    assert.equal((await client.listActions(noPreview.id)).length, 0);
    await assert.rejects(client.sendComputerInput(bot.id, noPreviewLease.token, input), { status: 409 });
    assert.deepEqual(backend.cleared, [identity.id, identity.id]);
  } finally {
    backend.snapshot = capture;
  }

  const cancelled = await client.createRun(bot.id, "Cancel while parked", randomUUID());
  const cancelledAction = await pendingAction(client, cancelled.id);
  const closedLease = await client.takeOverComputer(bot.id, { actionId: cancelledAction.id });
  assert.equal((await client.cancelRun(cancelled.id)).state, "cancelled");
  await assert.rejects(client.sendComputerInput(bot.id, closedLease.token, input), { status: 409 });

  const revoked = await client.createRun(bot.id, "Inspect desktop", randomUUID());
  const revokedAction = await pendingAction(client, revoked.id);
  const revokedLease = await client.takeOverComputer(bot.id, { actionId: revokedAction.id });
  await client.setBotTool(bot.id, "computer_request_takeover", false);
  assert.deepEqual(await client.listActions(revoked.id), []);
  assert.equal((await client.getRun(revoked.id)).error, "execution_authorization_revoked");
  await client.setBotTool(bot.id, "computer_request_takeover", true);
  await assert.rejects(client.sendComputerInput(bot.id, revokedLease.token, input), { status: 409, code: "computer_lease_invalid" });
  await assert.rejects(client.takeOverComputer(bot.id, { actionId: revokedAction.id }), { status: 404 });
  assert.deepEqual(backend.inputByDesktop.get(identity.id), [input]);

  const operator = await client.createUser("Service operator");
  const relief = await client.createUser("Replacement operator");
  const subject = await client.createServicePrincipal("Service desktop runner", operator.id);
  const desktopApp = await client.createApplication("Desktop app", ["bots", "computers"]);
  const authenticate = async (id) => new HyperbotClient(address, await client.issueAppCredential(desktopApp.id, id));
  const service = await authenticate(subject.id);
  const firstOperator = await authenticate(operator.id);
  const newOperator = await authenticate(relief.id);
  const serviceBot = await service.createBot("Service Atlas", "Use the desktop");
  await service.setBotTool(serviceBot.id, "computer_view", true);
  await service.setBotTool(serviceBot.id, "computer_request_takeover", true);
  const serviceRun = await service.createRun(serviceBot.id, "Inspect desktop", randomUUID());
  const serviceAction = await pendingAction(firstOperator, serviceRun.id);
  const target = { runId: serviceRun.id, actionId: serviceAction.id };
  await assert.rejects(service.takeOverComputer(serviceBot.id, target), { status: 404 });
  await assert.rejects(firstOperator.botComputer(serviceBot.id), { status: 404 });
  await assert.rejects(firstOperator.takeOverComputer(serviceBot.id), { status: 404 });
  assert.equal((await firstOperator.botComputer(serviceBot.id, serviceRun.id)).requiresLeaseForFrame, true);
  await assert.rejects(firstOperator.computerFrame(serviceBot.id, undefined, serviceRun.id),
    { status: 409, code: "computer_lease_required" });
  await assert.rejects(newOperator.takeOverComputer(serviceBot.id, target), { status: 404 });
  const oldLease = await firstOperator.takeOverComputer(serviceBot.id, target);
  await assert.rejects(service.computerFrame(serviceBot.id), { status: 409, code: "computer_taken_over" });
  await assert.rejects(firstOperator.computerFrame(serviceBot.id, undefined, serviceRun.id),
    { status: 409, code: "computer_lease_required" });
  const frame = await firstOperator.computerFrame(serviceBot.id, undefined, serviceRun.id, oldLease.token);
  assert.equal(Buffer.from(await frame.arrayBuffer()).toString("base64"), png);
  const refreshed = await firstOperator.takeOverComputer(serviceBot.id, target);
  await assert.rejects(firstOperator.computerFrame(serviceBot.id, undefined, serviceRun.id, oldLease.token),
    { status: 409, code: "computer_lease_invalid" });
  assert.equal((await firstOperator.computerFrame(serviceBot.id, undefined, serviceRun.id, refreshed.token)).status, 200);
  await client.setServiceOperator(subject.id, null);
  await client.setServiceOperator(subject.id, operator.id);
  await assert.rejects(firstOperator.sendComputerInput(serviceBot.id, refreshed.token, input),
    { status: 409, code: "computer_lease_invalid" });
  const renewed = await firstOperator.takeOverComputer(serviceBot.id, target);
  assert.equal((await firstOperator.computerFrame(serviceBot.id, undefined, serviceRun.id, renewed.token)).status, 200);
  await client.setServiceOperator(subject.id, relief.id);
  await assert.rejects(firstOperator.sendComputerInput(serviceBot.id, renewed.token, input), { status: 404 });
  await assert.rejects(firstOperator.computerFrame(serviceBot.id, undefined, serviceRun.id, renewed.token), { status: 404 });
  await assert.rejects(firstOperator.returnComputer(serviceBot.id, renewed.token), { status: 404 });
  const nextLease = await newOperator.takeOverComputer(serviceBot.id, target);
  assert.equal((await newOperator.computerFrame(serviceBot.id, undefined, serviceRun.id, nextLease.token)).status, 200);
  await newOperator.sendComputerInput(serviceBot.id, nextLease.token, input);
  await newOperator.returnComputer(serviceBot.id, nextLease.token);
  assert.equal((await service.waitForRun(serviceRun.id, undefined, AbortSignal.timeout(8_000))).output, "Completed.");
});

test("the Computer Shell extension requires a supported backend and leaves standard desktop tools available", async (t) => {
  const { builtinToolPlugins, executionToolServices } = await import("../packages/execution/dist/tool-plugins.js");
  const { computerShellPlugin } = await import("../packages/computer-shell/dist/index.js");
  const desktop = builtinToolPlugins(new FeatureSwitches()).find(plugin => plugin.id === executionToolServices.desktop.id);
  for (const enabled of [false, true]) {
    const host = await activatePlugins(enabled ? [desktop, computerShellPlugin()] : [desktop]);
    t.after(() => host.close());
    for (const hasShell of [false, true]) {
      const tools = host.require(executionToolServices.desktop)({}, { hasShell, canUseShell: hasShell }, {});
      const names = tools.definitions().map(tool => tool.name);
      assert(names.includes("computer_view"));
      assert.equal(names.includes("computer_shell"), enabled && hasShell);
    }
  }
});

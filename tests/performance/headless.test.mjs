import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { availableParallelism, release, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { Store } from "../../packages/persistence/dist/index.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { modelReply, startModelStream } from "../support/openai.mjs";
import { distribution, writePerformanceReport } from "../support/performance.mjs";
import { start, stop } from "../support/process.mjs";

const runFile = promisify(execFile);
const python = process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python";
const modelName = "hyperbot-performance-fixture";
const expectedAnswer = "The baseline task is complete.";
const firstChunk = "The baseline ";
const stateChanged = (event, state) => event.type === "run.state_changed" && event.state === state;

async function sampleProcess(pid, ticksPerSecond) {
  const { stdout } = await runFile("ps", ["-o", "rss=", "-o", "time=", "-p", String(pid)]);
  const [rss, cpuTime] = stdout.trim().split(/\s+/);
  let cpuMs;
  if (ticksPerSecond) {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    cpuMs = (Number(fields[11]) + Number(fields[12])) * 1_000 / ticksPerSecond;
  } else {
    const [dayOrClock, clock] = cpuTime.split("-");
    const days = clock ? Number(dayOrClock) : 0;
    const seconds = (clock ?? dayOrClock).split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
    cpuMs = (days * 86400 + seconds) * 1_000;
  }
  const rssKiB = Number(rss);
  assert(rssKiB > 0 && Number.isFinite(cpuMs));
  return { rssKiB, cpuMs };
}

async function idleResources(api, worker) {
  const ticks = process.platform === "linux" ? Number((await runFile("getconf", ["CLK_TCK"])).stdout) : undefined;
  const sample = () => Promise.all([api, worker].map(({ pid }) => sampleProcess(pid, ticks)));
  const before = await sample();
  const started = performance.now();
  await sleep(750);
  const after = await sample();
  const [apiUsage, workerUsage] = after.map(({ rssKiB, cpuMs }, index) => ({
    rssKiB,
    cpuTimeMs: Math.round(cpuMs - before[index].cpuMs),
  }));
  return { sampleIntervalMs: Math.round(performance.now() - started), api: apiUsage, worker: workerUsage };
}

async function modelFixture(t) {
  let held;
  let calls = 0;
  let compactions = 0;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const compacting = body.messages.some(({ role, content }) => role === "system" && typeof content === "string"
      && content.includes("Respond with TEXT ONLY"));
    if (compacting) {
      assert(!body.tools?.length);
      modelReply(response, body, { role: "assistant", content: "<summary>The earlier baseline tasks completed.</summary>" },
        { id: `baseline-compact-${++compactions}`, model: modelName });
      return;
    }
    const call = ++calls;
    const batch = held;
    if (batch) {
      batch.arrivals += 1;
      if (batch.arrivals === batch.expected) batch.admitted.resolve();
      if (batch.streamPreview) {
        assert.equal(body.stream, true);
        await batch.startPreview.promise;
        const stream = startModelStream(response, { id: `baseline-${call}`, model: modelName });
        batch.previewSentAt = performance.now();
        stream.write({ content: firstChunk });
        await batch.continue.promise;
        stream.write({ content: expectedAnswer.slice(firstChunk.length) });
        stream.finish();
        return;
      }
      await batch.continue.promise;
    }
    modelReply(response, body, { role: "assistant", content: expectedAnswer }, {
      id: `baseline-${call}`, model: modelName, usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    held?.startPreview.resolve();
    held?.continue.resolve();
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    calls: () => calls,
    compactions: () => compactions,
    hold(expected, streamPreview = false) {
      assert.equal(held, undefined);
      const batch = { expected, streamPreview, arrivals: 0, admitted: Promise.withResolvers(),
        startPreview: Promise.withResolvers(), continue: Promise.withResolvers(), previewSentAt: undefined };
      held = batch;
      return {
        admitted: batch.admitted.promise,
        startPreview: batch.startPreview.resolve,
        previewSentAt: () => batch.previewSentAt,
        release() {
          held = undefined;
          batch.startPreview.resolve();
          batch.continue.resolve();
        },
      };
    },
  };
}

async function firstStatesAndPreview(client, runId, signal, startPreview) {
  const seen = [];
  let states;
  for await (const event of client.events(runId, 0, signal)) {
    if (!states) {
      seen.push(event);
      if (stateChanged(event, "running")) {
        assert.deepEqual(seen.map(({ state }) => state), ["queued", "running"]);
        states = { queued: seen[0], running: event, receivedAt: Date.now(), receivedMonotonic: performance.now() };
        startPreview();
      }
    } else if (event.type === "run.output_changed" && event.change.delta) {
      assert.equal(event.change.delta, firstChunk);
      return { ...states, preview: event, previewReceivedAt: performance.now() };
    }
  }
  assert.fail(`No live preview for ${runId}`);
}

async function waitWhileOffline(client, runId, signal) {
  for (;;) {
    signal.throwIfAborted();
    const run = await client.getRun(runId);
    if (run.state === "succeeded") return run;
    assert.equal(run.state, "running");
    await sleep(10, undefined, { signal });
  }
}

test("records the headless performance baseline with real PersistentAgent, SDK and SQLite", { timeout: 90_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-performance-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { stdout } = await runFile(python, ["--version"]);
  const report = { environment: {
    platform: process.platform, arch: process.arch, kernel: release(), node: process.version,
    python: stdout.trim(), cpuCount: availableParallelism(), memoryMiB: Math.round(totalmem() / 2 ** 20),
  } };
  t.after(() => writePerformanceReport("test-results/performance/headless.json", report));
  const provider = await modelFixture(t);
  const apiToken = "hyperbot-benchmark-api-token";
  const workerToken = "hyperbot-benchmark-worker-token";
  const startAll = performance.now();
  const worker = await start(t, python, "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_PORT: "0", HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_MODEL: modelName,
    HYPERBOT_MODEL_URL: provider.url, HYPERBOT_MODEL_KEY: "performance-fixture-key",
  }, "Hyperbot worker listening at ");
  const workerMs = performance.now() - startAll;
  const startApi = performance.now();
  const startApiServer = () => start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_PORT: "0", HYPERBOT_API_TOKEN: apiToken, HYPERBOT_WORKER_TOKEN: workerToken,
    HYPERBOT_WORKER_URL: worker.address, HYPERBOT_DB: join(directory, "hyperbot.sqlite"),
    HYPERBOT_MAX_ACTIVE_RUNS: "2",
    HYPERBOT_DESKTOP_IMAGE: "", HYPERBOT_COMPOSIO_API_KEY: "", HYPERBOT_COMPOSIO_TOOLKITS: "",
  }, "Hyperbot API listening at ");
  let api = await startApiServer();
  try {
    let client = new HyperbotClient(api.address, apiToken);
    assert.equal((await client.health()).status, "ready");
    report.coldStartMs = {
      worker: Math.round(workerMs),
      apiToWorkerReady: Math.round(performance.now() - startApi),
      stack: Math.round(performance.now() - startAll),
    };
    const conversations = await Promise.all(["Alpha", "Beta"].map(async (name) => {
      const bot = await client.createBot(name, "Complete the fixed baseline prompt.");
      return client.createConversation(bot.id);
    }));
    const submit = (conversation) => client.sendMessage(conversation.id, "Complete the baseline task.", randomUUID());
    const signal = AbortSignal.timeout(45_000);
    const warmup = await submit(conversations[0]);
    assert.equal((await client.waitForRun(warmup.id, undefined, signal)).output, expectedAnswer);
    report.idleResources = await idleResources(api.child, worker.child);

    const receipt = [];
    const toRunning = [];
    const submitToSdkRunning = [];
    const persistedToSdk = [];
    const livePreview = [];
    const replay = [];
    for (let i = 0; i < 20; i += 1) {
      const held = provider.hold(1, true);
      let run;
      let states;
      try {
        const started = performance.now();
        run = await submit(conversations[i % conversations.length]);
        receipt.push(performance.now() - started);
        assert.equal(run.state, "queued");
        states = await firstStatesAndPreview(client, run.id, signal, held.startPreview);
        submitToSdkRunning.push(states.receivedMonotonic - started);
        toRunning.push(Date.parse(states.running.at) - Date.parse(states.queued.at));
        persistedToSdk.push(states.receivedAt - Date.parse(states.running.at));
        livePreview.push(states.previewReceivedAt - held.previewSentAt());
        assert.equal((await client.getRun(run.id)).state, "running");
      } finally {
        held.release();
      }
      assert.equal((await waitWhileOffline(client, run.id, signal)).output, expectedAnswer);
      const reconnect = performance.now();
      const recovered = await Array.fromAsync(client.events(run.id, states.preview.id, signal));
      replay.push(performance.now() - reconnect);
      assert.equal(recovered.at(-1)?.state, "succeeded");
      assert.deepEqual(recovered.map(({ id }) => id), [...new Set(recovered.map(({ id }) => id))].sort((a, b) => a - b));
      assert(recovered.every(({ id, runId }) => id > states.preview.id && runId === run.id));
      assert.equal(recovered.filter(({ type }) => type === "run.output_changed").map(({ change }) => change.delta ?? "").join(""),
        expectedAnswer.slice(firstChunk.length));
    }
    report.steadyStateMs = {
      submitToQueueReceipt: distribution(receipt), queuedToRunning: distribution(toRunning),
      submitToSdkRunning: distribution(submitToSdkRunning), persistedRunningToSdk: distribution(persistedToSdk), reconnectToCompleteReplay: distribution(replay),
      firstModelChunkToSdk: distribution(livePreview),
    };

    const concurrent = [];
    for (let i = 0; i < 5; i += 1) {
      const held = provider.hold(2);
      const started = performance.now();
      let pair;
      try {
        pair = await Promise.all(conversations.map(submit));
        await Promise.race([held.admitted, sleep(5_000, undefined, { ref: false }).then(() => {
          assert.fail("Two independent Bot requests did not reach the model concurrently");
        })]);
      } finally {
        held.release();
      }
      await Promise.all(pair.map(async ({ id }) => {
        const run = await client.waitForRun(id, undefined, signal);
        concurrent.push(performance.now() - started);
        assert.equal(run.output, expectedAnswer);
      }));
    }
    assert.equal(provider.calls(), 31);
    assert(provider.compactions() > 0);
    report.nativeCompactionCalls = provider.compactions();
    report.memoryFirstDeltaMs = {};
    const populations = new Map();
    for (const count of [0, 1_000, 10_000]) {
      populations.set(count, await client.createBot("Memory benchmark", "Reply briefly."));
    }
    // Seed offline so the fixture and the running API never compete for the SQLite writer.
    await stop(api.child);
    const seed = new Store(join(directory, "hyperbot.sqlite"));
    try {
      for (const [count, bot] of populations) {
        for (let i = 0; i < count; i++) seed.addMemory(bot.id, i ? `Archived preference ${i}.` : "Use the Kestrel signature.");
      }
    } finally { seed.close(); }
    api = await startApiServer();
    client = new HyperbotClient(api.address, apiToken);
    for (const [count, bot] of populations) {
      const measurements = {};
      for (const [kind, prompt] of [["greeting", "你好！"], ["followup", "Recall my Kestrel signature."]]) {
        const samples = [];
        for (let trial = 0; trial < 5; trial++) {
          const conversation = await client.createConversation(bot.id);
          const held = provider.hold(1, true);
          try {
            const start = performance.now();
            const run = await client.sendMessage(conversation.id, prompt, randomUUID());
            const observed = await firstStatesAndPreview(client, run.id, AbortSignal.timeout(8_000), held.startPreview);
            samples.push(observed.previewReceivedAt - start);
            held.release();
            await client.waitForRun(run.id, undefined, AbortSignal.timeout(8_000));
          } finally { held.release(); }
        }
        measurements[kind] = distribution(samples);
      }
      report.memoryFirstDeltaMs[count] = measurements;
    }
    report.twoBotSubmitToCompletionMs = distribution(concurrent);
    const limits = { submitToQueueReceipt: 300, submitToSdkRunning: 1_000 };
    report.p95LimitsMs = limits;
    t.diagnostic(JSON.stringify(report));
    for (const [metric, limit] of Object.entries(limits)) {
      assert(report.steadyStateMs[metric].p95 <= limit, `${metric} p95 exceeded ${limit} ms`);
    }
  } finally {
    await stop(api.child);
    await stop(worker.child);
  }
});

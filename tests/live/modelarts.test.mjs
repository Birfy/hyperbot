import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { modelArtsSettings } from "../support/live-dependencies.mjs";
import { writePerformanceReport } from "../support/performance.mjs";
import { start, stop } from "../support/process.mjs";

if (existsSync(".env")) process.loadEnvFile();

async function requestClarification(client, botId, states) {
  const signal = AbortSignal.timeout(130_000);
  const question = "What is the verification code?";
  const parameters = JSON.stringify({ question });
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const run = await client.createRun(botId,
      `I need to type a verification code into a form. Open the form by calling ask_user with exactly ${parameters}. After the tool returns, reply with the submitted code.`,
      randomUUID());
    for await (const event of client.events(run.id, 0, signal)) {
      if (event.type === "run.state_changed") states.push(event);
      if (event.type === "action.required") return { run, actionEventId: event.id, attempt };
    }
    const final = await client.getRun(run.id);
    assert.equal(final.state, "succeeded", `ModelArts clarification stopped with ${final.error ?? final.state}`);
    // A direct text reply ends this attempt without executing any tool. Try a new standalone run once.
  }
  assert.fail("The live model answered twice without pausing for the requested tool");
}

test("Huawei Cloud streams replies and resumes a user tool through Hyperbot and Agent Core", { timeout: 360_000 }, async (t) => {
  const { model, key, url, endpointType } = modelArtsSettings();
  const states = [];
  t.after(() => writePerformanceReport("test-results/diagnostics/modelarts.json", { states }));

  const folder = await mkdtemp(join(tmpdir(), "hyperbot-modelarts-"));
  const apiToken = randomBytes(32).toString("hex");
  const workerToken = randomBytes(32).toString("hex");
  let activeWorker;
  let activeServer;
  try {
    const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON || ".venv/bin/python", "workers/agent/worker.py", {
      HYPERBOT_MODEL: model,
      HYPERBOT_MODEL_KEY: key,
      HYPERBOT_MODEL_URL: url.href,
      HYPERBOT_WORKER_PORT: "0",
      HYPERBOT_WORKER_TOKEN: workerToken,
    }, "Hyperbot worker listening at ", { includeDiagnostics: false });
    activeWorker = worker.child;
    const server = await start(t, process.execPath, "apps/server/dist/main.js", {
      HYPERBOT_MODEL_KEY: "",
      HYPERBOT_API_TOKEN: apiToken,
      HYPERBOT_WORKER_TOKEN: workerToken,
      HYPERBOT_WORKER_URL: worker.address,
      HYPERBOT_PORT: "0",
      HYPERBOT_DB: join(folder, "test.sqlite"),
    }, "Hyperbot API listening at ", { includeDiagnostics: false });
    activeServer = server.child;

    const client = new HyperbotClient(server.address, apiToken);
    const bot = await client.createBot("MaaS smoke test", "Follow the user's response format exactly.");
    const marker = `HYPERBOT_MAAS_${randomBytes(4).toString("hex")}`;
    const submitted = performance.now();
    const run = await client.createRun(bot.id, `Reply with exactly this ASCII text and nothing else: ${marker}`, randomUUID());
    const chunks = [];
    let firstOutputMs;
    let runningAt;
    let firstOutputAt;
    const final = await client.waitForRun(run.id, (event) => {
      if (event.type === "run.state_changed") {
        states.push(event);
        if (event.state === "running") runningAt = Date.parse(event.at);
      }
      if (event.type === "run.output_changed" && event.change.delta !== null) {
        firstOutputMs ??= performance.now() - submitted;
        firstOutputAt ??= Date.parse(event.at);
        chunks.push(event.change.delta);
      }
    }, AbortSignal.timeout(105_000));
    const completedMs = performance.now() - submitted;
    assert.equal(final.state, "succeeded", `ModelArts execution failed with ${final.error ?? final.state}`);
    assert.ok(final.output?.includes(marker), "ModelArts reply did not contain the smoke test marker");
    assert.ok(chunks.join("").includes(marker), "ModelArts did not produce the smoke test marker in streamed output");
    assert.ok(Number.isFinite(runningAt) && Number.isFinite(firstOutputAt) && firstOutputMs !== undefined);

    const formBot = await client.createBot("MaaS clarification test",
      "You collect a code from the user through a form. Use ask_user with the exact arguments supplied in the request. After the tool replies, output only the user's code.");
    await client.setBotTool(formBot.id, "ask_user", true);
    const startedTool = performance.now();
    const { run: toolRun, actionEventId, attempt } = await requestClarification(client, formBot.id, states);
    assert.equal((await client.getRun(toolRun.id)).state, "waiting_user");
    const [action] = await client.listActions(toolRun.id);
    assert.equal(action?.toolName, "ask_user");
    assert.equal(action.kind, "clarification");
    assert(!action.parameters.options?.length, "The requested clarification should allow free text");
    const submitToToolMs = Math.round(performance.now() - startedTool);
    const code = `HB_TOOL_${randomBytes(5).toString("hex")}`;
    const resumed = performance.now();
    await client.resolveAction(action.id, { decision: "answer", text: code });
    const toolResult = await client.waitForRun(toolRun.id, (event) => {
      if (event.id > actionEventId && event.type === "run.state_changed") states.push(event);
    }, AbortSignal.timeout(105_000));
    assert.equal(toolResult.state, "succeeded", `ModelArts tool resume failed with ${toolResult.error ?? toolResult.state}`);
    assert.ok(toolResult.output?.includes(code), "The live model did not receive the answer returned by the tool");
    await writePerformanceReport("test-results/performance/modelarts.json", {
      model, regionEndpoint: url.hostname, endpointType,
      execution: "api-and-agent-core",
      submitToFirstOutputMs: Math.round(firstOutputMs),
      submitToCompleteMs: Math.round(completedMs),
      runningToFirstPersistedOutputMs: firstOutputAt - runningAt,
      clarificationAttempts: attempt, submitToToolMs, toolAnswerToCompleteMs: Math.round(performance.now() - resumed),
    });
  } finally {
    if (activeServer) await stop(activeServer);
    if (activeWorker) await stop(activeWorker);
    await rm(folder, { recursive: true, force: true });
  }
});

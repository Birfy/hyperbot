import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { writePerformanceReport } from "../support/performance.mjs";
import { start, stop } from "../support/process.mjs";

if (existsSync(".env")) process.loadEnvFile();

test("Huawei Cloud inference via the real Hyperbot API and Agent Core worker", { timeout: 165_000 }, async (t) => {
  const model = process.env.HYPERBOT_MODEL?.trim();
  const key = process.env.HYPERBOT_MODEL_KEY?.trim();
  const baseUrl = process.env.HYPERBOT_MODEL_URL?.trim();
  const missing = [
    ...(!model ? ["HYPERBOT_MODEL"] : []),
    ...(!key ? ["HYPERBOT_MODEL_KEY"] : []),
    ...(model === "deepseek-v4-flash" && !baseUrl ? ["HYPERBOT_MODEL_URL"] : []),
  ];
  assert.equal(missing.length, 0, `Set ${missing.join(", ")} for the enabled Huawei Cloud service`);
  const url = new URL(baseUrl || "https://api.modelarts-maas.com/openai/v1");
  const path = url.pathname.replace(/\/$/, "");
  const maas = /^api(?:-[a-z0-9-]+)?\.modelarts-maas\.com$/.test(url.hostname) && path === "/openai/v1";
  const onlineService = /^\/v2\/infer\/[\w-]+\/v1$/.test(path);
  assert.ok(url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash
    && ((maas && !url.port) || onlineService), "Use a Huawei Cloud MaaS or ModelArts online inference HTTPS base URL");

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
      if (event.type === "run.state_changed" && event.state === "running") runningAt = Date.parse(event.at);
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
    await writePerformanceReport("test-results/performance/modelarts.json", {
      model, regionEndpoint: url.hostname, endpointType: maas ? "maas" : "modelarts-online",
      execution: "api-and-agent-core",
      submitToFirstOutputMs: Math.round(firstOutputMs),
      submitToCompleteMs: Math.round(completedMs),
      runningToFirstPersistedOutputMs: firstOutputAt - runningAt,
    });
  } finally {
    if (activeServer) await stop(activeServer);
    if (activeWorker) await stop(activeWorker);
    await rm(folder, { recursive: true, force: true });
  }
});

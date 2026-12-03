import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WorkerRuntime } from "../../../packages/agent-core/dist/index.js";
import { KeywordMemories, RecentTurns } from "../../../packages/core/dist/index.js";
import { ComputerManager } from "../../../packages/execution/dist/computers.js";
import { createApi } from "../../../packages/http/dist/api.js";
import { FileArtifactStore } from "../../../packages/persistence/dist/artifacts.js";
import { FeatureSwitches } from "../../../packages/persistence/dist/features.js";
import { Store } from "../../../packages/persistence/dist/index.js";
import { HyperbotClient, HyperbotHttpError } from "../../../packages/sdk/dist/index.js";
import { createDesktopTestApi } from "../../../tests/support/computer-lifecycle.mjs";
import { modelReply, startModelStream } from "../../../tests/support/openai.mjs";
import { start, stop } from "../../../tests/support/process.mjs";
import { finish, pendingAction, token } from "./advanced-sdk-fixture.mjs";

const model = "nightly-agent-runtime";
const desktopFeatures = "desktop-cua,app-connections";

async function nativeFixture(t, respond) {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-nightly-native-"));
  const apps = new Map();
  const workerToken = "nightly-e2e-worker-fixture";
  let worker;
  const provider = createServer(async (request, response) => {
    try {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
      await respond(body, response);
    } catch (error) {
      response.writeHead(500).end();
      t.diagnostic(String(error));
    }
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(async () => {
    try {
      for (const app of apps.values()) await app.close();
    } finally {
      try { if (worker) await stop(worker.child); }
      finally {
        await new Promise((resolve) => provider.close(resolve));
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  async function restartWorker() {
    if (worker) await stop(worker.child);
    worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
      HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: model,
      HYPERBOT_MODEL_URL: `http://127.0.0.1:${provider.address().port}/v1`, HYPERBOT_MODEL_KEY: "loopback-fixture",
    }, "Hyperbot worker listening at ");
  }

  async function boot(name, { disabled, withTools = false } = {}) {
    await close(name);
    const store = new Store(join(directory, name + ".sqlite"), new FeatureSwitches(disabled));
    const desktops = new Set();
    const computers = withTools ? new ComputerManager(store, {
      width: 1024, height: 768, async running() { return [...desktops]; },
      async start(id) { desktops.add(id); }, async stop(id) { desktops.delete(id); },
    }) : undefined;
    const connector = withTools ? {
      webhookSecret: "nightly-connector-fixture",
      toolkits: () => [{ slug: "fixture", tools: [], triggers: [] }],
      definitions: () => [],
    } : undefined;
    const options = { store, token, computers, connector, memories: store, logger: false,
      runtime: new WorkerRuntime(new URL(worker.address), workerToken), artifacts: new FileArtifactStore(join(directory, name + "-files")),
      compressor: new RecentTurns(), retriever: new KeywordMemories() };
    const app = computers ? await createDesktopTestApi(options) : createApi(options);
    apps.set(name, app);
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    return { address, admin: new HyperbotClient(address, token) };
  }

  async function close(name) {
    await apps.get(name)?.close();
    apps.delete(name);
  }
  await restartWorker();
  return { boot, close, restartWorker };
}

test("HX-58 public SDK distinguishes disabled features, revoked credentials and model authorization errors", { timeout: 30_000 }, async (t) => {
  let deniedCalls = 0;
  let providerCalls = 0;
  const lab = await nativeFixture(t, (body, response) => {
    providerCalls++;
    const input = body.messages.findLast(({ role }) => role === "user").content;
    if (input === "Simulate upstream authorization failure") {
      deniedCalls++;
      response.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: {
        type: "authentication_error", message: "Synthetic provider authorization failure",
      } }));
      return;
    }
    modelReply(response, body, { role: "assistant", content: "Provider ready." }, { id: randomUUID(), model });
  });
  const full = await lab.boot("full", { withTools: true });
  const small = await lab.boot("minimal", { disabled: desktopFeatures });
  const [capable, minimal] = await Promise.all([full.admin.capabilities(), small.admin.capabilities()]);
  for (const name of ["desktop-cua", "app-connections"]) {
    assert(capable.features.includes(name));
    assert(!minimal.features.includes(name));
  }
  const enabled = await full.admin.createBot("Full deployment", "Answer the request.");
  const disabled = await small.admin.createBot("Minimal deployment", "Answer the request.");
  const unavailable = (feature) => (error) => error instanceof HyperbotHttpError
    && error.status === 503 && error.code === "capability_unavailable" && error.feature === feature;
  assert.equal((await full.admin.wakeComputer(enabled.id)).state, "ready");
  assert.deepEqual(await full.admin.connectorToolkits(), [{ slug: "fixture", tools: [], triggers: [] }]);
  await assert.rejects(small.admin.wakeComputer(disabled.id), unavailable("desktop-cua"));
  await assert.rejects(small.admin.connectorToolkits(), unavailable("app-connections"));

  const app = await full.admin.createApplication("Host application", ["bots", "computers", "connections"]);
  const owner = await full.admin.currentUser();
  const credential = await full.admin.createAppCredential(app.id, owner.id);
  const oldClient = new HyperbotClient(full.address, credential.token);
  const before = await oldClient.createRun(enabled.id, "Verify normal execution", randomUUID());
  assert.equal((await finish(oldClient, before.id)).output, "Provider ready.");

  const reduced = await lab.boot("full", { disabled: desktopFeatures });
  const reopened = new HyperbotClient(reduced.address, credential.token);
  assert.equal((await reopened.getBot(enabled.id)).id, enabled.id);
  await assert.rejects(reopened.wakeComputer(enabled.id), unavailable("desktop-cua"));
  await assert.rejects(reopened.connectorToolkits(), unavailable("app-connections"));
  const bad = await reopened.createRun(enabled.id, "Simulate upstream authorization failure", randomUUID());
  const failed = await finish(reopened, bad.id);
  assert.deepEqual([failed.state, failed.error], ["failed", "execution_failed"]);
  assert.equal((await reopened.runSummary(bad.id)).failureStage, "execution");
  assert(deniedCalls >= 1);
  const beforeRevocation = providerCalls;
  await reduced.admin.revokeAppCredential(app.id, credential.credential.id);
  await assert.rejects(reopened.createRun(enabled.id, "A revoked client cannot dispatch", randomUUID()),
    (error) => error instanceof HyperbotHttpError && error.status === 401 && error.feature === undefined);
  assert.equal(providerCalls, beforeRevocation);
  t.diagnostic(JSON.stringify({ enabledRun: before.id, failedRun: bad.id, simulatedProviderStatus: 401 }));
});

test("HX-60 cold restart restores one run and separates measured from unknown model usage", { timeout: 40_000 }, async (t) => {
  const calls = [];
  const text = "# Customer handover\nThe delivery reconciliation is complete.";
  const lab = await nativeFixture(t, (body, response) => {
    if (body.messages.some(({ content }) => typeof content === "string" && content.includes('"decision":"ignore|respond|intervene"'))) {
      calls.push({ model: body.model, phase: "routing", reported: false });
      modelReply(response, body, { role: "assistant", content: '{"decision":"respond","effort":"quick","reason":"fixture"}' },
        { id: randomUUID(), model });
      return;
    }
    const reviewed = body.messages.some(({ role }) => role === "tool");
    calls.push({ model: body.model, phase: reviewed ? "resume" : "approval", reported: !reviewed });
    if (reviewed) {
      modelReply(response, body, { role: "assistant", content: "Reconciled the handover." }, { id: randomUUID(), model });
      return;
    }
    const call = { id: "handover-file", type: "function", function: { name: "save_text_artifact",
      arguments: JSON.stringify({ name: "Handover.md", format: "markdown", text }) } };
    const usage = { prompt_tokens: 17, completion_tokens: 4, total_tokens: 21 };
    if (body.stream) {
      const stream = startModelStream(response, { id: randomUUID(), model });
      stream.write({ tool_calls: [{ ...call, index: 0 }] });
      stream.finish("tool_calls", usage);
    } else {
      modelReply(response, body, { role: "assistant", content: null, tool_calls: [call] }, { id: randomUUID(), model, usage });
    }
  });
  const { admin } = await lab.boot("recovery");
  const bot = await admin.createBot("Handover owner", "Prepare the customer handover.", { enabledTools: ["save_text_artifact"] });
  const group = await admin.createGroup("Project handover");
  await admin.addGroupMember(group.id, "bot", bot.id);
  const key = randomUUID();
  const submission = { input: "Reconcile the handover", mentionedBotIds: [bot.id] };
  const { runs: [original] } = await admin.postGroupMessage(group.id, submission, key);
  const approval = await pendingAction(admin, original.id);
  assert.equal(approval.toolName, "save_text_artifact");
  assert.deepEqual(await admin.listArtifacts(original.id), []);
  const events = admin.events(original.id, 0, AbortSignal.timeout(6_000));
  let cursor;
  for await (const event of events) {
    if (event.type === "action.required" && event.actionId === approval.id) { cursor = event.id; break; }
  }
  assert(cursor);
  const before = await admin.runContext(original.id);
  const budgetBefore = (await admin.runUsage(original.id, before.attempt)).totals;
  assert.deepEqual([before.model.id, budgetBefore.calls, budgetBefore.measuredCalls], [model, calls.length, 1]);

  await lab.close("recovery");
  await lab.restartWorker();
  const { address, admin: reopened } = await lab.boot("recovery");
  const pending = await reopened.runSummary(original.id);
  assert.deepEqual([pending.run.id, pending.run.state, pending.run.attempt], [original.id, "waiting_user", before.attempt]);
  assert.deepEqual(await reopened.listActions(original.id), [approval]);
  assert.deepEqual(await reopened.runContext(original.id), before);
  assert.equal((await reopened.postGroupMessage(group.id, submission, key)).runs[0].id, original.id);
  const resolution = { decision: "approve" };
  const accepted = await reopened.resolveAction(approval.id, resolution);
  assert.deepEqual(await reopened.resolveAction(approval.id, resolution), accepted);
  const final = await finish(reopened, original.id);
  assert.deepEqual([final.attempt, final.output], [before.attempt, "Reconciled the handover."]);
  const replay = await Array.fromAsync(reopened.events(original.id, cursor));
  assert.deepEqual(replay.filter(({ type }) => type === "action.resolved").map(({ actionId }) => actionId), [approval.id]);
  assert(replay.some(({ type, state }) => type === "run.state_changed" && state === "succeeded"));

  const [artifact, ...duplicates] = await reopened.listArtifacts(original.id);
  assert.deepEqual(duplicates, []);
  const bytes = Buffer.from(await (await reopened.downloadArtifact(artifact.id)).arrayBuffer());
  const sha256 = (value) => createHash("sha256").update(value).digest("hex");
  assert.equal(sha256(bytes), sha256(text));
  await reopened.publishArtifact(artifact.id);
  assert.deepEqual((await reopened.listResultDeliveries(original.id)).map(({ artifactId, status }) => [artifactId, status]),
    [[null, "published"], [artifact.id, "published"]]);
  const { totals } = await reopened.runUsage(original.id, before.attempt);
  assert.deepEqual([totals.calls, totals.measuredCalls, totals.unknownCalls, totals.unreportedCalls, totals.inputTokens, totals.outputTokens],
    [calls.length, 1, calls.length - 1, 0, 17, 4]);
  assert.deepEqual(calls.filter(({ phase }) => phase !== "routing"),
    [{ model, phase: "approval", reported: true }, { model, phase: "resume", reported: false }]);
  const grouped = await reopened.usage({ botId: bot.id, groupBy: "model" });
  assert.deepEqual(grouped.buckets.map(({ key, calls: count }) => [key, count]), [[model, calls.length]]);

  const other = await reopened.createUser("Other application user");
  const operator = await reopened.createApplication("Other application", ["bots"]);
  const foreign = new HyperbotClient(address, await reopened.issueAppCredential(operator.id, other.id));
  await assert.rejects(foreign.runSummary(original.id), { status: 404 });
  await assert.rejects(foreign.runUsage(original.id), { status: 404 });
  await assert.rejects(foreign.downloadArtifact(artifact.id), { status: 404 });
  t.diagnostic(JSON.stringify({ runId: original.id, artifactId: artifact.id, model, totals, sha256: sha256(bytes) }));
});

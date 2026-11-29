import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createApi } from "../packages/http/dist/api.js";
import { Store } from "../packages/persistence/dist/store.js";
import { nativeWebhookIngress } from "../packages/automation/dist/index.js";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";

function delivery(origin, registration, eventId, body, options = {}) {
  const secret = registration.secret;
  const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1_000));
  const signature = createHmac("sha256", secret).update(`${timestamp}\n${eventId}\n`).update(options.signBody ?? body).digest("hex");
  return fetch(new URL(`/v1/hooks/${registration.rule.id}`, origin), {
    method: "POST",
    signal: options.signal,
    headers: {
      "Content-Type": "application/json",
      "X-Hyperbot-Event-Id": eventId,
      "X-Hyperbot-Timestamp": timestamp,
      "X-Hyperbot-Signature": `v1=${signature}`,
    },
    body,
  });
}

test("signed webhook enqueues exactly once and delivers through the original group handoff", async (t) => {
  const token = "local-webhooks-test-token1";
  const store = new Store(":memory:", undefined, {
    id: "delayed-webhook-publisher", version: "1",
    publish(publication, commit) {
      if (publication.kind === "message" && publication.text === "answer-2" && publication.delivery.attempts === 0) {
        throw new Error("The group publisher is temporarily unavailable");
      }
      return commit();
    },
  });
  const requests = [];
  let firstRetryFixture = true;
  const app = createApi({
    token, store, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories(),
    runtime: {
      async execute(request) {
        requests.push(structuredClone(request));
        if (request.input.includes("retry webhook fixture") && firstRetryFixture) {
          firstRetryFixture = false;
          throw new Error("temporary fixture failure");
        }
        return { protocol: 1, runId: request.runId, output: `answer-${requests.length}` };
      },
    },
  });
  t.after(() => app.close());
  const origin = await app.listen({ port: 0, host: "127.0.0.1" });
  const admin = new HyperbotClient(origin, token);
  const user = await admin.createUser("Automation tester");
  const chat = await admin.createApplication("Main", ["bots", "groups"]);
  const current = new HyperbotClient(origin, await admin.issueAppCredential(chat.id, user.id));
  const other = new HyperbotClient(origin, token);
  const bot = await current.createBot("Prepare", "Prepare the result");
  const editor = await current.createBot("Edit", "Deliver the result");
  const group = await current.createGroup("Webhook results");
  await current.addGroupMember(group.id, "bot", bot.id);
  await current.addGroupMember(group.id, "bot", editor.id);
  const registration = await current.createWebhook({
    name: "Reporting event", botId: bot.id, groupId: group.id, handoffBotId: editor.id,
    instruction: "Generate the report.", payloadFields: ["summary"],
  });
  assert.deepEqual(await current.listWebhooks(), [registration.rule]);
  assert.deepEqual(await other.listWebhooks(), []);
  await assert.rejects(other.webhookHistory(registration.rule.id), { status: 404 });
  await assert.rejects(other.disableWebhook(registration.rule.id), { status: 404 });
  assert.equal((await fetch(new URL("/v1/webhooks", origin))).status, 401);

  const body = '{ "summary": "Three deployments", "botId": "untrusted" }';
  assert.equal((await delivery(origin, registration, "bad-body", body.trim() + "\n", { signBody: body })).status, 401);
  assert.equal((await delivery(origin, registration, "stale", body, {
    timestamp: Math.floor(Date.now() / 1_000) - 600,
  })).status, 401);
  assert.equal((await delivery(origin, registration, "bad-json", "{")).status, 400);
  assert.equal((await delivery(origin, registration, "bad-shape", "[]")).status, 422);
  assert.deepEqual(await current.listGroupMessages(group.id), []);
  assert.deepEqual(await current.webhookHistory(registration.rule.id), []);

  const simultaneous = await Promise.all([delivery(origin, registration, "evt-01", body), delivery(origin, registration, "evt-01", body)]);
  assert.deepEqual(simultaneous.map(({ status }) => status).sort(), [200, 202]);
  const receipts = await Promise.all(simultaneous.map((response) => response.json()));
  assert.equal(receipts[0].runId, receipts[1].runId);
  assert.deepEqual(receipts.map(({ duplicate }) => duplicate).sort(), [false, true]);
  const conflict = await delivery(origin, registration, "evt-01", '{"summary":"different"}');
  assert.equal(conflict.status, 409);

  const run = await current.waitForRun(receipts[0].runId, undefined, AbortSignal.timeout(5_000));
  assert.equal(run.state, "succeeded");
  assert.equal(run.output, "answer-2");
  assert.equal(requests.length, 2);
  assert.deepEqual(JSON.parse(requests[0].input), { instruction: "Generate the report.", webhook_data: { summary: "Three deployments" } });
  assert.equal(requests[1].handoff.output, "answer-1");
  assert.equal((await current.listGroupMessages(group.id)).length, 1);
  const [pendingHistory] = await current.webhookHistory(registration.rule.id);
  assert.equal(pendingHistory.runState, "succeeded");
  assert.equal(pendingHistory.replyDeliveryStatus, "pending");
  assert.equal(pendingHistory.canRetry, undefined);
  const [pendingRule] = await current.listWebhooks({ includeLatest: true });
  assert.deepEqual(pendingRule.latestResult, {
    at: pendingHistory.acceptedAt, runId: run.id, runState: "succeeded", replyDeliveryStatus: "pending",
  });
  const [pending] = await current.listResultDeliveries(run.childRunId);
  assert.equal(pending.status, "pending");
  assert.equal((await current.retryResultDelivery(run.childRunId, pending.id)).status, "published");
  assert.equal((await current.listWebhooks({ includeLatest: true }))[0].latestResult.replyDeliveryStatus, "published");
  assert.equal(requests.length, 2);
  const messages = await current.listGroupMessages(group.id);
  assert.deepEqual(messages.map(({ source, authorName, text }) => [source, authorName, text]),
    [["webhook", "Automation tester", "Webhook · Reporting event"], ["chat", "Edit", "answer-2"]]);
  const history = await current.webhookHistory(registration.rule.id);
  assert.equal(history.length, 1);
  assert.ok(Number.isFinite(Date.parse(history[0].acceptedAt)));
  assert.deepEqual(history[0], { acceptedAt: history[0].acceptedAt, eventId: "evt-01", runId: run.id, runState: "succeeded", runError: null,
    replyDeliveryStatus: "published" });
  const rotated = { ...registration, secret: await current.rotateWebhookSecret(registration.rule.id) };
  assert.equal((await delivery(origin, registration, "evt-01", body)).status, 401);
  const afterRotation = await delivery(origin, rotated, "evt-01", body);
  assert.equal(afterRotation.status, 200);
  assert.deepEqual(await afterRotation.json(), { runId: run.id, duplicate: true });
  await current.disableWebhook(registration.rule.id);
  assert.equal((await delivery(origin, rotated, "after-disable", body)).status, 404);
  assert.deepEqual(await current.webhookHistory(registration.rule.id), history);

  const retryHook = await current.createWebhook({
    name: "Retry original event", botId: bot.id, groupId: group.id, instruction: "retry webhook fixture", payloadFields: ["summary"],
  });
  const failedReceipt = await (await delivery(origin, retryHook, "retry-event", body)).json();
  const failed = await current.waitForRun(failedReceipt.runId, undefined, AbortSignal.timeout(5_000));
  assert.equal(failed.state, "failed");
  assert.equal((await current.webhookHistory(retryHook.rule.id))[0].canRetry, true);
  await current.addGroupMember(group.id, "user", (await other.currentUser()).id);
  assert.equal((await other.getRun(failed.id)).state, "failed");
  assert.equal((await other.runSummary(failed.id)).canRetryAutomation, undefined);
  await assert.rejects(other.retryAutomation(failed.id, "observer"), { status: 404 });
  assert.equal((await current.retryAutomation(failed.id, "retry-accepted-event")).id, failed.id);
  const retried = await current.waitForRun(failed.id, undefined, AbortSignal.timeout(5_000));
  assert.equal(retried.state, "succeeded");
  assert.equal(retried.attempt, 1);
  const replay = await delivery(origin, retryHook, "retry-event", body);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), { runId: failed.id, duplicate: true });
  assert.deepEqual(requests.filter(({ runId }) => runId === failed.id).map(({ input }) => JSON.parse(input)),
    Array(2).fill({ instruction: "retry webhook fixture", webhook_data: { summary: "Three deployments" } }));
  assert.equal((await current.listGroupMessages(group.id)).filter(({ runId }) => runId === failed.id).length, 1);

  const appWebhook = await current.createWebhook({ name: "App owned", botId: bot.id, instruction: "Execute." });
  await admin.disableApplication(chat.id);
  assert.equal((await delivery(origin, appWebhook, "after-revocation", "{}")).status, 404);
  assert.equal(requests.length, 4);
});

test("keyed Webhook creation and credential rotation can be retried after losing a response", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-webhook-creation-"));
  const database = join(directory, "base.sqlite");
  const token = "webhook-creation-owner-token1";
  let app;
  t.after(async () => { try { await app?.close(); } finally { await rm(directory, { recursive: true, force: true }); } });
  async function open() {
    const store = new Store(database);
    app = createApi({ store, token, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories(),
      runtime: { async execute({ runId }) { return { protocol: 1, runId, output: "Recorded" }; } } });
    const origin = await app.listen({ port: 0, host: "127.0.0.1" });
    return { client: new HyperbotClient(origin, token), origin };
  }
  let { client } = await open();
  const bot = await client.createBot("Reporter", "Write a report");
  const spec = { name: "Incoming report", botId: bot.id, instruction: "Record the report", authentication: "bearer" };
  const key = "initial-webhook";
  const receipts = await Promise.all([client.createWebhook(spec, key), client.createAutomation("webhook", spec, key)]);
  const created = receipts.find((receipt) => "secret" in receipt);
  assert.match(created.secret, /^[a-f0-9]{64}$/);
  assert.deepEqual(receipts.find((receipt) => "replayed" in receipt), { rule: created.rule, replayed: true });
  assert.deepEqual(await client.listWebhooks(), [created.rule]);
  await assert.rejects(client.createWebhook({ ...spec, authentication: "hmac-sha256" }, key), { status: 409, code: "idempotency_conflict" });
  await app.close();
  let restarted = await open();
  client = restarted.client;
  assert.deepEqual(await client.createWebhook(spec, key), { rule: created.rule, replayed: true });
  const send = (secret) => fetch(new URL(`/v1/hooks/${created.rule.id}`, restarted.origin), {
    method: "POST", body: "{}", headers: { "content-type": "application/json", authorization: `Bearer ${secret}`,
      "x-hyperbot-event-id": "webhook-verify-rotation" },
  });
  const accepted = await send(created.secret);
  assert.equal(accepted.status, 202);
  const { runId } = await accepted.json();
  assert.equal((await client.waitForRun(runId, undefined, AbortSignal.timeout(5_000))).output, "Recorded");
  const rotation = { idempotencyKey: "replace-after-network-loss", replacement: randomBytes(32).toString("hex") };
  const firstRotation = await fetch(new URL(`/v1/webhooks/${created.rule.id}/rotate-secret`, restarted.origin), {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`,
      "idempotency-key": rotation.idempotencyKey }, body: JSON.stringify({ replacement: rotation.replacement }),
  });
  assert.equal(firstRotation.status, 200);
  await firstRotation.body.cancel();
  const saved = new DatabaseSync(database, { readOnly: true });
  try {
    const digest = createHash("sha256").update(rotation.replacement).digest("hex");
    assert.equal(saved.prepare("SELECT secret FROM webhooks WHERE id = ?").get(created.rule.id).secret, digest);
    assert.equal(saved.prepare("SELECT replacement_hash AS digest FROM webhook_rotation_requests WHERE webhook_id = ?")
      .get(created.rule.id).digest, digest);
  } finally { saved.close(); }
  await app.close();
  restarted = await open();
  client = restarted.client;
  const replacement = await client.rotateWebhookSecret(created.rule.id, rotation);
  assert.equal(replacement, rotation.replacement);
  await assert.rejects(client.rotateWebhookSecret(created.rule.id, { ...rotation, replacement: randomBytes(32).toString("hex") }),
    { status: 409, code: "idempotency_conflict" });
  assert.equal((await send(created.secret)).status, 401);
  const replay = await send(replacement);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), { runId, duplicate: true });
  const newer = await client.rotateWebhookSecret(created.rule.id);
  await assert.rejects(client.rotateWebhookSecret(created.rule.id, rotation),
    { status: 409, code: "webhook_rotation_superseded" });
  await assert.rejects(client.rotateWebhookSecret(created.rule.id, { ...rotation, idempotencyKey: "reuse-old-replacement" }),
    { status: 409, code: "webhook_replacement_used" });
  assert.equal((await send(replacement)).status, 401);
  assert.equal((await send(newer)).status, 200);
  await client.disableWebhook(created.rule.id);
  assert.deepEqual(await client.createWebhook(spec, key), { rule: { ...created.rule, enabled: false }, replayed: true });
});

test("Bearer Webhooks authenticate by rule, store only a digest and preserve accepted events through migration and rotation", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-webhook-auth-"));
  const database = join(directory, "hyperbot.sqlite");
  const token = "local-webhook-admin-token";
  let app;
  t.after(async () => {
    await app?.close();
    await rm(directory, { recursive: true, force: true });
  });
  const requests = [];
  async function boot(webhookIngress) {
    const store = new Store(database);
    app = createApi({ token, store, memories: store, webhookIngress, compressor: new RecentTurns(), retriever: new KeywordMemories(),
      runtime: { async execute(request) {
        requests.push(request);
        return { protocol: 1, runId: request.runId, output: "Event handled" };
      } } });
    const origin = await app.listen({ port: 0, host: "127.0.0.1" });
    return { origin, client: new HyperbotClient(origin, token) };
  }
  const first = await boot();
  const bot = await first.client.createBot("Automation bot", "Process the event.");
  const spec = { name: "Incoming changes", botId: bot.id, instruction: "Process the change.", payloadFields: ["title"] };
  const legacy = await first.client.createWebhook(spec);
  const previous = await delivery(first.origin, legacy, "previous-event", "{}");
  assert.equal(previous.status, 202);
  const priorReceipt = await previous.json();
  await first.client.waitForRun(priorReceipt.runId, undefined, AbortSignal.timeout(5_000));
  await app.close();
  app = undefined;
  const legacyDb = new DatabaseSync(database);
  legacyDb.exec(`ALTER TABLE runs DROP COLUMN desktop_revision; ALTER TABLE webhooks DROP COLUMN authentication;
    ALTER TABLE agent_requests DROP COLUMN tool_bindings; ALTER TABLE agent_requests DROP COLUMN memory_ids; PRAGMA user_version = 33`);
  legacyDb.close();

  const { origin, client } = await boot();
  assert((await client.capabilities()).features.includes("webhook-bearer"));
  assert.deepEqual((await client.listWebhooks()).map(({ id, authentication }) => [id, authentication]), [[legacy.rule.id, "hmac-sha256"]]);
  const oldReplay = await delivery(origin, legacy, "previous-event", "{}");
  assert.equal(oldReplay.status, 200);
  assert.deepEqual(await oldReplay.json(), { ...priorReceipt, duplicate: true });
  const registration = await client.createWebhook({ ...spec, authentication: "bearer" });
  const sibling = await client.createWebhook({ ...spec, authentication: "bearer" });
  assert.equal(registration.rule.authentication, "bearer");
  await assert.rejects(client.createWebhook({ ...spec, authentication: null }), { status: 400 });
  const publicRules = await client.listWebhooks();
  assert(!JSON.stringify(publicRules).includes(registration.secret));

  const body = JSON.stringify({ title: "Updated report", botId: "untrusted" });
  function bearer(target, credential, eventId = "report-1", payload = body) {
    return fetch(new URL(`/v1/hooks/${target.rule.id}`, origin), { method: "POST", body: payload,
      headers: { "content-type": "application/json", authorization: `Bearer ${credential}`, "x-hyperbot-event-id": eventId } });
  }
  assert.equal((await bearer(registration, token)).status, 401);
  assert.equal((await bearer(registration, sibling.secret)).status, 401);
  assert.equal((await bearer(legacy, legacy.secret)).status, 401);
  assert.equal((await delivery(origin, registration, "report-1", body)).status, 401);
  assert.equal((await bearer(registration, registration.secret, "bad event id")).status, 400);
  assert.deepEqual(await client.webhookHistory(registration.rule.id), []);

  const deliveries = await Promise.all([bearer(registration, registration.secret), bearer(registration, registration.secret)]);
  deliveries.sort((left, right) => right.status - left.status);
  assert.deepEqual(deliveries.map(({ status }) => status), [202, 200]);
  const [receipt, concurrentReplay] = await Promise.all(deliveries.map((response) => response.json()));
  assert.deepEqual(concurrentReplay, { ...receipt, duplicate: true });
  const run = await client.waitForRun(receipt.runId, undefined, AbortSignal.timeout(5_000));
  assert.equal(run.state, "succeeded");
  assert.deepEqual(JSON.parse(requests.at(-1).input), { instruction: spec.instruction, webhook_data: { title: "Updated report" } });
  assert.equal((await bearer(registration, registration.secret, "report-1", "{}")).status, 409);
  const rotated = await client.rotateWebhookSecret(registration.rule.id);
  assert.notEqual(rotated, registration.secret);
  assert.equal((await bearer(registration, registration.secret)).status, 401);
  const replay = await bearer(registration, rotated);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), { ...receipt, duplicate: true });
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const query = db.prepare("SELECT secret FROM webhooks WHERE id = ?");
    assert.equal(query.get(registration.rule.id).secret, createHash("sha256").update(rotated).digest("hex"));
    assert.equal(query.get(legacy.rule.id).secret, legacy.secret);
  } finally { db.close(); }
  await client.disableWebhook(registration.rule.id);
  assert.equal((await bearer(registration, rotated, "after-disable")).status, 404);
  assert.equal((await client.webhookHistory(registration.rule.id)).length, 1);
  assert.equal(requests.length, 2);

  await app.close();
  app = undefined;
  const custom = await boot({ verify: () => false });
  assert(!(await custom.client.capabilities()).features.includes("webhook-bearer"));
  await assert.rejects(custom.client.createWebhook({ ...spec, authentication: "bearer" }),
    { status: 503, code: "webhook_authentication_unavailable" });
  const unavailable = await fetch(new URL(`/v1/hooks/${sibling.rule.id}`, custom.origin), { method: "POST", body,
    headers: { "content-type": "application/json", authorization: `Bearer ${sibling.secret}`, "x-hyperbot-event-id": "after-switch" } });
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await custom.client.webhookHistory(sibling.rule.id), []);
});


test("asynchronous Webhook verification rechecks credentials, rules and request liveness before enqueueing", { timeout: 15_000 }, async (t) => {
  const token = "webhook-async-verifier-owner-token";
  const store = new Store(":memory:");
  const held = new Map();
  const requests = [];
  const app = createApi({
    token, store, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories(),
    webhookIngress: {
      async verify(receipt, signal) {
        const pending = held.get(receipt.eventId);
        if (pending) {
          pending.started.resolve(signal);
          await pending.release.promise;
        }
        if (receipt.eventId === "verifier-outage") throw new Error("Fixture verifier unavailable");
        return nativeWebhookIngress.verify(receipt);
      },
      async verifyBearer(receipt) { return nativeWebhookIngress.verifyBearer(receipt); },
    },
    runtime: { async execute(request) {
      requests.push(request);
      return { protocol: 1, runId: request.runId, output: "Handled" };
    } },
  });
  t.after(async () => {
    for (const pending of held.values()) pending.release.resolve();
    await app.close();
  });
  const origin = await app.listen({ port: 0, host: "127.0.0.1" });
  const owner = new HyperbotClient(origin, token);
  const bot = await owner.createBot("Async verifier fixture", "Summarize the event.");
  const spec = { botId: bot.id, name: "Async verifier fixture", instruction: "Summarize the event." };
  let registration = await owner.createWebhook(spec);
  const accepted = await delivery(origin, registration, "accepted", "{}");
  assert.equal(accepted.status, 202);
  const receipt = await accepted.json();
  await owner.waitForRun(receipt.runId, undefined, AbortSignal.timeout(5_000));
  const originalHistory = await owner.webhookHistory(registration.rule.id);

  function hold(eventId) {
    const pending = { started: Promise.withResolvers(), release: Promise.withResolvers() };
    held.set(eventId, pending);
    return pending;
  }
  const rotating = hold("before-rotate");
  const withOldSecret = delivery(origin, registration, "before-rotate", "{}");
  await rotating.started.promise;
  registration = { ...registration, secret: await owner.rotateWebhookSecret(registration.rule.id) };
  rotating.release.resolve();
  assert.equal((await withOldSecret).status, 404);
  const duplicate = await delivery(origin, registration, "accepted", "{}");
  assert.equal(duplicate.status, 200);
  assert.deepEqual(await duplicate.json(), { runId: receipt.runId, duplicate: true });

  const abandoned = hold("abandoned");
  const clientAbort = new AbortController();
  const closedRequest = assert.rejects(delivery(origin, registration, "abandoned", "{}", { signal: clientAbort.signal }),
    { name: "AbortError" });
  const verifierSignal = await abandoned.started.promise;
  const observedAbort = new Promise((resolve) => verifierSignal.addEventListener("abort", resolve, { once: true }));
  clientAbort.abort();
  await closedRequest;
  await observedAbort;
  abandoned.release.resolve();

  const disabling = hold("before-disable");
  const whileEnabled = delivery(origin, registration, "before-disable", "{}");
  await disabling.started.promise;
  await owner.disableWebhook(registration.rule.id);
  disabling.release.resolve();
  assert.equal((await whileEnabled).status, 404);
  assert.deepEqual(await owner.webhookHistory(registration.rule.id), originalHistory);

  const sibling = await owner.createWebhook(spec);
  const failed = await delivery(origin, sibling, "verifier-outage", "{}");
  assert.equal(failed.status, 503);
  assert.equal((await failed.json()).error, "webhook_verifier_unavailable");
  assert.deepEqual(await owner.webhookHistory(sibling.rule.id), []);

  const bearer = await owner.createWebhook({ ...spec, authentication: "bearer" });
  const verified = await fetch(new URL(`/v1/hooks/${bearer.rule.id}`, origin), { method: "POST", body: "{}",
    headers: { "content-type": "application/json", authorization: `Bearer ${bearer.secret}`, "x-hyperbot-event-id": "valid" } });
  assert.equal(verified.status, 202);
  await owner.waitForRun((await verified.json()).runId, undefined, AbortSignal.timeout(5_000));

  const shuttingDown = hold("during-shutdown");
  const unfinished = delivery(origin, sibling, "during-shutdown", "{}").then(({ status }) => status, () => undefined);
  const shutdownSignal = await shuttingDown.started.promise;
  const observedShutdown = new Promise((resolve) => shutdownSignal.addEventListener("abort", resolve, { once: true }));
  const closing = app.close();
  await observedShutdown;
  shuttingDown.release.resolve();
  assert([undefined, 503].includes(await unfinished));
  await closing;
  assert.equal(requests.length, 2);
});

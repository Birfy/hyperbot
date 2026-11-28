import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { createApi } from "../apps/server/dist/api.js";
import { Store } from "../apps/server/dist/store.js";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { revertApplicationCredentials } from "./support/legacy-db.mjs";

const adminToken = "access-test-owner-token";

async function serve(t, store, runtime = { execute: async () => assert.fail("Unexpected execution") }, configure) {
  const app = createApi({ store, runtime, token: adminToken, memories: store,
    retriever: new KeywordMemories(), compressor: new RecentTurns() });
  configure?.(app);
  t.after(() => app.close());
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  return { base, admin: new HyperbotClient(base, adminToken) };
}

async function subscribe(base, path, token, origin, cursor) {
  const response = await fetch(new URL(path, base), { headers: {
    authorization: `Bearer ${token}`, origin, "last-event-id": String(cursor),
  }, signal: AbortSignal.timeout(4_000) });
  assert.equal(response.status, 200);
  const stream = response.body.getReader();
  const initial = await stream.read();
  assert.match(Buffer.from(initial.value).toString(), /^: connected/);
  return stream;
}

async function action(client, runId) {
  const deadline = AbortSignal.timeout(5_000);
  for (;;) {
    const [pending] = await client.listActions(runId);
    if (pending) return pending;
    const current = await client.getRun(runId);
    assert.ok(["queued", "running", "waiting_user"].includes(current.state), current.error);
    await sleep(25, undefined, { signal: deadline });
  }
}

test("service credentials submit API, scheduled and signed runs and delegate intervention to a human with access", async (t) => {
  const token = adminToken;
  let now = Date.parse("2027-03-05T00:00:00Z");
  const store = new Store(":memory:");
  const runtime = {
    async execute(request) {
      return { protocol: 1, runId: request.runId, continuation: "approval", tools: [{
        interruptId: "save", callId: "file", name: "save_text_artifact",
        parameters: { name: "report.md", text: "# Results", format: "markdown" },
      }] };
    },
    async resume(runId, _continuation, replies) {
      assert.match(replies[0].content, /Artifact ID:/);
      return { protocol: 1, runId, output: "Report saved." };
    },
    async discard() {},
  };
  const app = createApi({ store, token, runtime, memories: store, retriever: new KeywordMemories(),
    compressor: new RecentTurns(), clock: () => now, schedulePollMs: 20 });
  t.after(() => app.close());
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const admin = new HyperbotClient(base, token);
  const reviewer = await admin.createUser("Reviewer");
  const observer = await admin.createUser("Observer");
  const service = await admin.createServicePrincipal("Morning reports", reviewer.id);
  assert.equal(service.kind, "service");
  await assert.rejects(admin.createServicePrincipal("Invalid", service.id), { status: 400, code: "invalid_service_operator" });
  const appForService = await admin.createApplication("Scheduler host", ["bots", "groups"]);
  const appForPeople = await admin.createApplication("Review workbench", ["bots", "groups"]);
  const appForPrivate = await admin.createApplication("Private only", ["bots"]);
  const credential = async (application, subject) => new HyperbotClient(base, await admin.issueAppCredential(application.id, subject.id));
  const robot = await credential(appForService, service);
  const human = await credential(appForPeople, reviewer);
  const foreign = await credential(appForPeople, observer);
  const privateOnly = await credential(appForPrivate, reviewer);
  assert.deepEqual(await robot.currentUser(), service);
  assert.deepEqual(await human.currentUser(), reviewer);
  await assert.rejects(robot.setServiceOperator(service.id, observer.id), { status: 403 });
  const bot = await robot.createBot("Writer", "Write reports");
  await robot.setBotTool(bot.id, "save_text_artifact", true);

  const direct = await robot.createRun(bot.id, "Write a private report", randomUUID());
  const directAction = await action(human, direct.id);
  assert.deepEqual(await robot.listActions(direct.id), []);
  await assert.rejects(robot.resolveAction(directAction.id, { decision: "approve" }), { status: 403, code: "human_action_required" });
  await assert.rejects(foreign.getRun(direct.id), { status: 404 });
  await assert.rejects(human.getBot(bot.id), { status: 404 });
  const directApproved = await human.resolveAction(directAction.id, { decision: "approve" });
  assert.equal(directApproved.resolvedBy, reviewer.id);
  assert.ok(Number.isFinite(Date.parse(directApproved.resolvedAt)));
  assert.deepEqual(await human.resolveAction(directAction.id, { decision: "approve" }), directApproved);
  assert.equal((await robot.waitForRun(direct.id, undefined, AbortSignal.timeout(5_000))).output, "Report saved.");
  const [directArtifact] = await human.listArtifacts(direct.id);
  assert.equal(await (await human.downloadArtifact(directArtifact.id)).text(), "# Results");

  const group = await robot.createGroup("Morning briefing");
  await robot.addGroupMember(group.id, "bot", bot.id);
  await robot.addGroupMember(group.id, "user", observer.id);
  const { message, runs: [groupChat] } = await robot.postGroupMessage(group.id,
    { input: "Write a group report", mentionedBotIds: [bot.id] }, randomUUID());
  assert.equal(message.authorSubjectKind, "service");
  assert.equal((await foreign.listGroupMessages(group.id))[0].authorSubjectKind, "service");
  assert.equal((await foreign.listGroupMembers(group.id)).find(({ id }) => id === service.id).subjectKind, "service");
  await assert.rejects(human.getRun(groupChat.id), { status: 404 });
  await robot.addGroupMember(group.id, "user", reviewer.id);
  const groupAction = await action(human, groupChat.id);
  assert.equal((await human.runSummary(groupChat.id)).delegated, true);
  assert.deepEqual(await foreign.listActions(groupChat.id), []);
  await assert.rejects(privateOnly.resolveAction(groupAction.id, { decision: "approve" }), { status: 404 });
  await admin.setServiceOperator(service.id, observer.id);
  await assert.rejects(human.getRun(direct.id), { status: 404 });
  assert.equal((await human.runSummary(groupChat.id)).canManage, false);
  await assert.rejects(human.resolveAction(groupAction.id, { decision: "approve" }), { status: 404 });
  assert.equal((await foreign.resolveAction(groupAction.id, { decision: "approve" })).resolvedBy, observer.id);
  assert.equal((await foreign.waitForRun(groupChat.id, undefined, AbortSignal.timeout(5_000))).state, "succeeded");

  const schedule = await robot.createSchedule({ name: "Daily report", botId: bot.id, groupId: group.id,
    instruction: "Scheduled report", startAtLocal: "2027-03-05T00:01", cadence: "daily", timeZone: "UTC" });
  now += 60_000;
  const deadline = AbortSignal.timeout(5_000);
  let occurrence;
  while (!(occurrence = (await robot.scheduleHistory(schedule.id)).find(({ mode }) => mode === "automatic"))) {
    await sleep(20, undefined, { signal: deadline });
  }
  assert.equal((await robot.getRun(occurrence.runId)).triggerSource, "schedule");
  await foreign.resolveAction((await action(foreign, occurrence.runId)).id, { decision: "approve" });
  assert.equal((await robot.waitForRun(occurrence.runId, undefined, deadline)).state, "succeeded");

  const hook = await robot.createWebhook({ name: "Incoming data", botId: bot.id, groupId: group.id, instruction: "Webhook report" });
  const stamp = String(Math.floor(Date.now() / 1000));
  const payload = "{}";
  const eventId = randomUUID();
  const signature = createHmac("sha256", hook.secret).update(`${stamp}\n${eventId}\n${payload}`).digest("hex");
  const received = await fetch(`${base}/v1/hooks/${hook.rule.id}`, { method: "POST", body: payload, headers: {
    "content-type": "application/json", "x-hyperbot-event-id": eventId, "x-hyperbot-timestamp": stamp,
    "x-hyperbot-signature": `v1=${signature}`,
  } });
  assert.equal(received.status, 202);
  const { runId } = await received.json();
  const webhookAction = await action(foreign, runId);
  await admin.setServiceOperator(service.id, null);
  await assert.rejects(foreign.resolveAction(webhookAction.id, { decision: "approve" }), { status: 404 });
  assert.equal((await robot.getRun(runId)).state, "waiting_user");
  await admin.setServiceOperator(service.id, reviewer.id);
  await human.resolveAction(webhookAction.id, { decision: "approve" });
  assert.equal((await robot.waitForRun(runId, undefined, AbortSignal.timeout(5_000))).state, "succeeded");
  const sources = (await human.listGroupMessages(group.id)).filter(({ authorId }) => authorId === service.id);
  assert.deepEqual(sources.map(({ source, authorSubjectKind }) => [source, authorSubjectKind]),
    [["chat", "service"], ["schedule", "service"], ["webhook", "service"]]);
  const events = human.groupEvents(group.id, 0, AbortSignal.timeout(5_000));
  try {
    const { value: event } = await events.next();
    assert.equal(event.type, "group.message.created");
    assert.equal(event.message.authorSubjectKind, "service");
  } finally { await events.return(); }
});

test("origin updates and credential revocation close event streams while approved applications retain the task", async (t) => {
  const resumes = [];
  const discarded = [];
  const { base, admin } = await serve(t, new Store(":memory:"), {
    async execute(request) {
      return { protocol: 1, runId: request.runId, continuation: "fixture", tools: [{
        interruptId: "ask", callId: "one", name: "ask_user", parameters: { question: "Which?" },
      }] };
    },
    async resume(runId, _continuation, replies) {
      resumes.push(runId);
      assert.match(replies[0].content, /Proceed/);
      return { protocol: 1, runId, output: "Finished" };
    },
    async discard(runId) { discarded.push(runId); },
  });
  const user = await admin.createUser("Coordinator");
  await assert.rejects(admin.createApplication("Invalid", ["bots"], { allowedOrigins: ["https://app.example.test/path"] }), { status: 400 });
  await assert.rejects(admin.createApplication("Wildcard", ["bots"], { allowedOrigins: ["*"] }), { status: 400 });
  const initialOrigin = "https://app.example.test";
  const nextOrigin = "https://agent.example.test:8443";
  const registered = await admin.createApplication("Origin-bound", ["bots", "groups"], {
    allowedOrigins: ["HTTPS://App.Example.test:443/", initialOrigin],
  });
  assert.deepEqual(registered.allowedOrigins, [initialOrigin]);
  const initial = await admin.createAppCredential(registered.id, user.id, "old server");
  const next = await admin.createAppCredential(registered.id, user.id, "new server");
  const other = await admin.createApplication("Headless", ["bots", "groups"]);
  const headless = new HyperbotClient(base, await admin.issueAppCredential(other.id, user.id));
  await assert.rejects(admin.revokeAppCredential(other.id, initial.credential.id), { status: 404 });
  assert.deepEqual(await admin.listAppCredentials(registered.id), [initial.credential, next.credential]);
  assert.deepEqual((await admin.listApplications()).map(({ id }) => id), [registered.id, other.id]);
  const wrong = new HyperbotClient(base, initial.token, { origin: "https://app.example.test.evil.test" });
  await assert.rejects(wrong.currentUser(), { status: 403, code: "origin_not_allowed" });
  await assert.rejects(new HyperbotClient(base, initial.token).currentUser(), { status: 403, code: "origin_not_allowed" });
  const first = new HyperbotClient(base, initial.token, { origin: initialOrigin });
  const bot = await first.createBot("Shared bot", "Ask once.");
  const conversation = await first.createConversation(bot.id);
  await first.setBotTool(bot.id, "ask_user", true);
  const run = await first.sendMessage(conversation.id, "Keep running", randomUUID());
  const pending = await action(first, run.id);
  const startsAt = Number.MAX_SAFE_INTEGER;
  const opening = await subscribe(base, `/v1/conversations/${conversation.id}/events`, initial.token, initialOrigin, startsAt);
  await admin.setApplicationOrigins(registered.id, [nextOrigin]);
  assert.equal((await opening.read()).done, true);
  assert.equal((await headless.getRun(run.id)).state, "waiting_user");
  await assert.rejects(first.getBot(bot.id), { status: 403, code: "origin_not_allowed" });

  const upgraded = new HyperbotClient(base, next.token, { origin: nextOrigin });
  assert.deepEqual(await upgraded.currentUser(), user);
  await assert.rejects(upgraded.listAppCredentials(registered.id), { status: 403, code: "owner_required" });
  const oldAtNewOrigin = new HyperbotClient(base, initial.token, { origin: nextOrigin });
  const group = await upgraded.createGroup("Group access");
  const groupStream = await subscribe(base, `/v1/groups/${group.id}/events`, initial.token, nextOrigin, startsAt);
  const runStream = await subscribe(base, `/v1/runs/${run.id}/events`, initial.token, nextOrigin, startsAt);
  await admin.revokeAppCredential(registered.id, initial.credential.id);
  assert.equal((await groupStream.read()).done, true);
  assert.equal((await runStream.read()).done, true);
  await assert.rejects(oldAtNewOrigin.currentUser(), { status: 401 });
  assert.ok((await admin.listAppCredentials(registered.id))[0].revokedAt);
  assert.equal((await upgraded.getRun(run.id)).state, "waiting_user");
  await upgraded.resolveAction(pending.id, { decision: "answer", text: "Proceed" });
  assert.equal((await headless.waitForRun(run.id, undefined, AbortSignal.timeout(5_000))).output, "Finished");

  const paused = await upgraded.sendMessage(conversation.id, "Disable while waiting", randomUUID());
  const abandoned = await action(upgraded, paused.id);
  await admin.disableApplication(registered.id);
  assert.equal((await headless.getRun(paused.id)).error, "execution_authorization_revoked");
  assert.deepEqual(await headless.listActions(paused.id), []);
  await assert.rejects(headless.resolveAction(abandoned.id, { decision: "answer", text: "Proceed" }), { status: 409 });
  assert.deepEqual(resumes, [run.id]);
  assert.deepEqual(discarded, [paused.id]);
  assert.equal((await admin.listApplications())[0].enabled, false);
  assert.equal((await headless.getBot(bot.id)).name, "Shared bot");
});

test("a credential revoked before an HTTP upload finishes cannot submit a command", { timeout: 12_000 }, async (t) => {
  const begins = Promise.withResolvers();
  const { base, admin } = await serve(t, new Store(":memory:"), undefined, (app) => {
    app.addHook("onRequest", async ({ headers }) => {
      if (headers["x-access-fixture"] === "stream") begins.resolve();
    });
  });
  const user = await admin.createUser("Uploader");
  const registration = await admin.createApplication("Uploader", ["bots"]);
  const issued = await admin.createAppCredential(registration.id, user.id);
  const sibling = new HyperbotClient(base, await admin.issueAppCredential(registration.id, user.id));
  const text = JSON.stringify({ name: "Must not be created", instructions: "Test" });
  const completed = Promise.withResolvers();
  const upload = httpRequest(new URL("/v1/bots", base), { method: "POST", headers: {
    authorization: `Bearer ${issued.token}`, "content-type": "application/json",
    "content-length": Buffer.byteLength(text), "x-access-fixture": "stream",
  }, signal: AbortSignal.timeout(5_000) }, (result) => {
    result.resume();
    completed.resolve(result.statusCode);
  });
  upload.on("error", completed.reject);
  upload.write(text.slice(0, -1));
  await begins.promise;
  await admin.revokeAppCredential(registration.id, issued.credential.id);
  upload.end(text.slice(-1));
  assert.equal(await completed.promise, 401);
  assert.deepEqual(await sibling.listBots(), []);
});

test("v22 application credentials retain their bearer tokens and gain independently revocable IDs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hyperbot-access-v22-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "hyperbot.sqlite");
  const before = new Store(path);
  const user = before.access.createUser("Existing member");
  const source = before.access.createApplication("Existing app", ["bots"]);
  const previous = before.access.issueCredential(source.id, user.id);
  before.close();
  const legacy = new DatabaseSync(path);
  try {
    revertApplicationCredentials(legacy);
    legacy.exec("PRAGMA user_version = 22");
  } finally { legacy.close(); }
  const { base, admin } = await serve(t, new Store(path));
  const original = new HyperbotClient(base, previous.token);
  assert.deepEqual(await original.currentUser(), user);
  assert.deepEqual((await admin.listApplications())[0].allowedOrigins, []);
  const [credential] = await admin.listAppCredentials(source.id);
  assert.notEqual(credential.id, previous.credential.id);
  assert.deepEqual([credential.userId, credential.createdAt], [user.id, null]);
  await admin.revokeAppCredential(source.id, credential.id);
  await assert.rejects(original.currentUser(), { status: 401 });
});

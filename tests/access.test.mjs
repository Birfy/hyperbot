import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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

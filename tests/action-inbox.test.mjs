import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createApi } from "../packages/http/dist/api.js";
import { localAdmin } from "../packages/persistence/dist/access.js";
import { Store } from "../packages/persistence/dist/store.js";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";

test("the inbox skips inaccessible actions, signals partial replies and replays expiry", { timeout: 15_000 }, async (t) => {
  const store = new Store(":memory:");
  const token = "fixture-admin-action-inbox";
  const app = createApi({ store, token, compressor: new RecentTurns(), retriever: new KeywordMemories(),
    runtime: { workerId: async () => null, execute: () => assert.fail("The fixture should not claim work") } });
  t.after(() => app.close());
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  const admin = new HyperbotClient(address, token);
  const desktopApp = await admin.createApplication("Private tasks", ["bots"]);
  const reviewCredential = await admin.issueAppCredential(desktopApp.id, localAdmin.userId);
  const reader = new HyperbotClient(address, reviewCredential);
  const bot = await admin.createBot("Inbox bot", "Wait for the fixture");
  const service = await admin.createServicePrincipal("Service");
  const robot = new HyperbotClient(address, await admin.issueAppCredential(desktopApp.id, service.id));
  await assert.rejects(robot.actionInbox(), { status: 403, code: "human_action_required" });
  await assert.rejects(robot.actionEvents().next(), { status: 403, code: "human_action_required" });
  const snapshot = await reader.actionInbox();
  assert.deepEqual(snapshot.items, []);

  function park(run, count = 1) {
    const claim = store.claim();
    assert.equal(claim.id, run.id);
    const calls = Array.from({ length: count }, (_, index) => ({
      name: "ask_user", interruptId: `question-${index}`, callId: `call-${index}`, parameters: { question: "Private question" },
      definition: { name: "ask_user", version: "1", description: "Ask a question", effect: "user_input", parameters: {} },
    }));
    store.startToolPause(run.id, randomUUID(), calls, Date.now() + 60_000);
    store.releaseRunLease(claim);
  }

  // The same human may manage these runs in chat, but the current app has no group scope.
  for (let index = 0; index < 101; index++) {
    const group = store.groups.create(`Private feed fixture ${index}`, localAdmin.userId);
    store.groups.addMember(group.id, "bot", bot.id);
    const dispatched = store.postGroup(group.id, "Group task", [bot.id], null, randomUUID(), localAdmin);
    park(dispatched.dispatch.runs[0]);
  }
  const run = store.enqueue(bot.id, null, "Direct task", randomUUID()).run;
  park(run, 2);
  const [first, second] = await reader.listActions();
  assert.deepEqual([first.runId, second.runId], [run.id, run.id]);
  const current = await reader.actionInbox();
  assert.deepEqual(current.items.map(({ id }) => id), [first.id, second.id]);
  const events = reader.actionEvents(snapshot.eventCursor, AbortSignal.timeout(7_000));
  t.after(() => events.return());
  const opened = (await events.next()).value;
  assert.deepEqual(opened, { id: opened.id, type: "action.required", at: opened.at, runId: run.id, actionId: first.id });
  assert.equal((await events.next()).value.actionId, second.id);

  const answer = { decision: "answer", text: "Private answer" };
  const received = events.next();
  const result = await admin.resolveAction(first.id, answer);
  assert.deepEqual(await reader.resolveAction(first.id, answer), result);
  const resolved = (await received).value;
  assert.equal(resolved.type, "action.resolved");
  assert.equal(resolved.actionId, first.id);
  assert.equal("resolution" in resolved, false);
  assert.equal((await reader.getRun(run.id)).state, "waiting_user");
  assert.deepEqual((await reader.actionInbox()).items.map(({ id }) => id), [second.id]);
  await events.return();

  await reader.cancelRun(run.id);
  const replay = reader.actionEvents(resolved.id, AbortSignal.timeout(7_000));
  t.after(() => replay.return());
  const expired = (await replay.next()).value;
  assert.deepEqual(expired, { id: expired.id, type: "action.expired", at: expired.at, runId: run.id, actionId: second.id });
  assert.deepEqual((await reader.actionInbox()).items, []);
  const history = await Array.fromAsync(reader.events(run.id));
  assert.deepEqual(history.filter(({ type }) => type === "action.resolved"), [resolved]);
});

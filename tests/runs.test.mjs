import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createApi } from "../packages/http/dist/api.js";
import { Store } from "../packages/persistence/dist/store.js";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";

test("workbench lists authorized runs and attaches a task only to its Bot's authorized conversation", async (t) => {
  const store = new Store(":memory:");
  const token = "workbench-http-owner-fixture";
  const app = createApi({
    store, token, runtime: { execute: async ({ runId }) => ({ protocol: 1, runId, output: "Done." }) },
    compressor: new RecentTurns(), retriever: new KeywordMemories(), memories: store,
  });
  t.after(() => app.close());
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  const admin = new HyperbotClient(base, token);
  const alice = await admin.createUser("Alice");
  const peer = await admin.createUser("Bob");
  const appEntry = await admin.createApplication("Workbench", ["bots", "groups"]);
  const groupOnly = await admin.createApplication("Group reader", ["groups"]);
  const aliceClient = new HyperbotClient(base, await admin.issueAppCredential(appEntry.id, alice.id));
  const bobClient = new HyperbotClient(base, await admin.issueAppCredential(appEntry.id, peer.id));
  const bobReader = new HyperbotClient(base, await admin.issueAppCredential(groupOnly.id, peer.id));
  const bot = await aliceClient.createBot("Scout", "Read the task.");
  const second = await aliceClient.createBot("Writer", "Write the result.");
  const outsider = await bobClient.createBot("Private", "Do only Bob's task.");
  const conversation = await aliceClient.createConversation(bot.id);
  const wrong = await aliceClient.createConversation(second.id);
  const foreign = await bobClient.createConversation(outsider.id);
  await assert.rejects(aliceClient.createRun(bot.id, "Wrong Bot", randomUUID(), wrong.id), { status: 404 });
  await assert.rejects(aliceClient.createRun(bot.id, "Foreign conversation", randomUUID(), foreign.id), { status: 404 });

  const key = randomUUID();
  const direct = await aliceClient.createRun(bot.id, "Direct", randomUUID());
  const attached = await aliceClient.createRun(bot.id, "Attached", key, conversation.id);
  assert.equal((await aliceClient.sendMessage(conversation.id, "Attached", key)).id, attached.id);
  await assert.rejects(aliceClient.createRun(bot.id, "Attached", key), { status: 409 });
  assert.deepEqual((await aliceClient.listRuns(conversation.id)).map(({ id }) => id), [attached.id]);
  const group = await aliceClient.createGroup("Shared reports");
  await aliceClient.addGroupMember(group.id, "user", peer.id);
  await aliceClient.addGroupMember(group.id, "bot", bot.id);
  const { runs: [shared] } = await aliceClient.postGroupMessage(group.id, { input: "Shared", mentionedBotIds: [bot.id] }, randomUUID());
  const personal = await bobClient.createRun(outsider.id, "Private task", randomUUID());
  await aliceClient.waitForRun(shared.id, undefined, AbortSignal.timeout(5000));

  const latest = await aliceClient.runs({ limit: 1 });
  assert.deepEqual(latest.items.map(({ run }) => run.id), [shared.id]);
  assert.equal(latest.before, shared.id);
  const earlier = await aliceClient.runs({ before: latest.before, limit: 10, state: "succeeded" });
  assert.deepEqual(earlier.items.map(({ run }) => run.id), [attached.id, direct.id]);
  assert.equal(earlier.before, null);
  assert.equal(earlier.items[0].canManage, true);
  assert.match(earlier.items[0].createdAt, /^\d{4}-\d\d-\d\dT/);
  assert.equal(earlier.items[0].botName, "Scout");
  const sharedView = await bobReader.runSummary(shared.id);
  assert.equal(sharedView.canManage, false);
  assert.equal(sharedView.groupName, "Shared reports");
  assert.deepEqual((await bobClient.runs()).items.map(({ run }) => run.id), [personal.id, shared.id]);
  assert.deepEqual((await bobReader.runs()).items.map(({ run }) => run.id), [shared.id]);
  await assert.rejects(bobReader.runSummary(attached.id), { status: 404 });
  await assert.rejects(bobReader.runs({ before: attached.id }), { status: 400 });
  await assert.rejects(aliceClient.runs({ limit: 101 }), { status: 400 });
  await assert.rejects(aliceClient.runs({ state: "unrecognized" }), { status: 400 });
  await aliceClient.removeGroupMember(group.id, "user", peer.id);
  assert.deepEqual((await bobReader.runs()).items, []);
  await assert.rejects(bobReader.runSummary(shared.id), { status: 404 });
});

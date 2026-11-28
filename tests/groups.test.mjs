import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApi } from "../apps/server/dist/api.js";
import { localAdmin } from "../apps/server/dist/access.js";
import { migrateV1, Sqlite } from "../apps/server/dist/database.js";
import { Store } from "../apps/server/dist/store.js";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";

async function tempDb(t) {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-groups-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "base.sqlite");
}

test("group chat snapshots retain source runs, page stable history and resume at the next event", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const group = store.groups.create("Updates", localAdmin.userId);
  const unrelated = store.groups.create("Other room", localAdmin.userId);
  const bot = store.createBot("Writer", "Draft the update.");
  store.groups.addMember(group.id, "bot", bot.id);
  for (let index = 1; index <= 63; index++) store.postGroup(group.id, `Message ${index}`, [], null, `k-${index}`, localAdmin);
  const { dispatch } = store.postGroup(group.id, "Write", [bot.id], null, "writer", localAdmin);
  const other = store.postGroup(unrelated.id, "Unrelated", [], null, "unrelated", localAdmin);
  const latest = store.groupChatPage(group.id);
  assert.equal(latest.messages.length, 60);
  assert.equal(latest.messages[0].text, "Message 5");
  assert.deepEqual(latest.runs, [{ sourceMessageId: dispatch.message.id, run: { ...dispatch.runs[0] } }]);
  assert.equal(store.groupChatPage(group.id, other.dispatch.message.id), undefined);
  const older = store.groupChatPage(group.id, latest.before);
  assert.deepEqual(older.messages.map(({ text }) => text), ["Message 1", "Message 2", "Message 3", "Message 4"]);
  assert.equal(older.before, null);
  store.postGroup(group.id, "After snapshot", [], null, "after", localAdmin);
  assert.deepEqual(store.groups.eventsAfter(group.id, latest.eventCursor).map(({ message }) => message.text), ["After snapshot"]);
});

test("schema v1 upgrades in place and migrated private submissions stay idempotent", async (t) => {
  const path = await tempDb(t);
  const legacy = new Sqlite(path);
  migrateV1(legacy);
  legacy.exec(`
    INSERT INTO bots VALUES ('legacy-bot', 'Legacy', 'Legacy instructions');
    INSERT INTO conversations VALUES ('legacy-private', 'legacy-bot');
    INSERT INTO memories VALUES ('legacy-memory', 'legacy-bot', 'old note');
    INSERT INTO runs VALUES ('legacy-run', 'legacy-bot', 'legacy-private', 'hello', 'succeeded', 'old answer', NULL, 'old-key');
    INSERT INTO events (run_id, state, at) VALUES ('legacy-run', 'succeeded', '2026-11-28T00:00:00Z');
  `);
  legacy.close();
  let store = new Store(path);
  t.after(() => store.close());
  assert.equal(store.listBots(localAdmin.userId)[0].id, "legacy-bot");
  assert.equal(store.getConversation("legacy-private", localAdmin.userId).botId, "legacy-bot");
  const [oldMemory] = store.listMemories("legacy-bot");
  assert.equal(oldMemory.text, "old note");
  assert.equal(oldMemory.visibility, "private");
  assert.equal(oldMemory.id, "legacy-memory");
  assert.equal(oldMemory.createdFrom.kind, "legacy");
  assert.equal(store.visibleRun("legacy-run", localAdmin).output, "old answer");
  assert.deepEqual(store.eventsAfter("legacy-run", 0).map(({ state }) => state), ["succeeded"]);
  assert.equal(store.enqueue("legacy-bot", "legacy-private", "hello", "old-key").created, false);
  const other = store.access.createUser("Other");
  assert.equal(store.visibleRun("legacy-run", { ...localAdmin, userId: other.id }), undefined);
  const assigned = store.computer("legacy-bot");
  assert.match(assigned.id, /^[0-9a-f-]{36}$/);
  store.close();
  store = new Store(path);
  assert.deepEqual(store.computer("legacy-bot"), assigned);
});

test("handoff restart keeps a queued child and atomically resolves an interrupted child", async (t) => {
  const path = await tempDb(t);
  let store = new Store(path);
  t.after(() => store.close());
  const group = store.groups.create("Deployment notes", localAdmin.userId);
  const first = store.createBot("First", "Prepare the inputs");
  const second = store.createBot("Second", "Write the final");
  store.groups.addMember(group.id, "bot", first.id);
  store.groups.addMember(group.id, "bot", second.id);

  function enqueue(input) {
    const root = store.postGroup(group.id, input, [first.id], second.id, input, localAdmin).dispatch.runs[0];
    const claim = store.claim();
    assert.equal(claim.id, root.id);
    store.finish(root.id, "succeeded", "stage", null);
    store.releaseRunLease(claim);
    assert.equal(store.getRun(root.id).state, "waiting_child");
    return store.getRun(root.id);
  }

  function restart() {
    store.close();
    store = new Store(path);
    store.interruptStaleRuns();
  }

  const queued = enqueue("Keep the child");
  restart();
  assert.equal(store.getRun(queued.id).state, "waiting_child");
  const child = store.claim();
  assert.equal(child.id, queued.childRunId);
  store.finish(queued.childRunId, "succeeded", "final", null);
  store.releaseRunLease(child);
  store.finish(queued.childRunId, "succeeded", "duplicate", null);
  assert.equal(store.getRun(queued.id).output, "final");
  assert.deepEqual(store.groups.messages(group.id).filter(({ authorKind }) => authorKind === "bot").map(({ text }) => text),
    ["final"]);

  const interrupted = enqueue("Interrupt the child");
  assert.equal(store.claim().id, interrupted.childRunId);
  restart();
  assert.equal(store.getRun(interrupted.id).state, "interrupted");
  assert.equal(store.getRun(interrupted.childRunId).state, "interrupted");
  assert.equal(store.claim(), undefined);

  const cancellable = enqueue("Cancel the child");
  const stopped = store.cancelRun(cancellable);
  assert.deepEqual(stopped.stopped.map(({ runId }) => runId), [cancellable.id, cancellable.childRunId]);
  assert.equal(store.getRun(cancellable.id).state, "cancelled");
  assert.equal(store.getRun(cancellable.childRunId).state, "cancelled");
  assert.deepEqual(store.cancelRun(cancellable).stopped, []);
  assert.equal(store.claim(), undefined);
});

test("disabling an application closes its stream and rejects its pending execution and publication", async (t) => {
  const store = new Store(":memory:");
  const ownerToken = "local-admin-test-token-one";
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  const executed = [];
  const app = createApi({
    store, token: ownerToken, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories(),
    runtime: {
      async execute(request) {
        executed.push(request.runId);
        started.resolve();
        await pending.promise;
        return { protocol: 1, runId: request.runId, output: "must not publish" };
      },
    },
  });
  t.after(async () => {
    pending.resolve();
    await app.close();
  });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  const owner = new HyperbotClient(address, ownerToken);
  const user = await owner.createUser("User");
  const source = await owner.createApplication("Source", ["groups", "bots"]);
  const observer = await owner.createApplication("Observer", ["groups"]);
  const submitting = new HyperbotClient(address, await owner.issueAppCredential(source.id, user.id));
  const seeing = new HyperbotClient(address, await owner.issueAppCredential(observer.id, user.id));
  const group = await submitting.createGroup("Revocation");
  const bot = await submitting.createBot("Bot", "Answer");
  await submitting.addGroupMember(group.id, "bot", bot.id);
  const command = { input: "wait for revocation", mentionedBotIds: [bot.id] };
  const active = (await submitting.postGroupMessage(group.id, command, "active")).runs[0];
  const queued = (await submitting.postGroupMessage(group.id, command, "queued")).runs[0];
  await started.promise;

  const stream = submitting.events(active.id, 0, AbortSignal.timeout(4_000));
  assert.equal((await stream.next()).value.state, "queued");
  assert.equal((await stream.next()).value.state, "running");
  await owner.disableApplication(source.id);
  assert.equal((await stream.next()).done, true);
  pending.resolve();

  for (const job of [active, queued]) {
    const result = await seeing.waitForRun(job.id, undefined, AbortSignal.timeout(4_000));
    assert.equal(result.state, "failed");
    assert.equal(result.error, "execution_authorization_revoked");
  }
  assert.deepEqual(executed, [active.id]);
  assert.deepEqual((await seeing.listGroupMessages(group.id)).map(({ authorKind }) => authorKind), ["user", "user"]);
});

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApi } from "../packages/http/dist/api.js";
import { localAdmin } from "../packages/persistence/dist/access.js";
import { Store } from "../packages/persistence/dist/store.js";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { hostExecutionInputLimit } from "../packages/contracts/dist/index.js";
import { seedLegacyDatabase } from "./support/legacy-db.mjs";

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
  store.removeGroupMember(group.id, "bot", bot.id);
  store.groups.addMember(group.id, "bot", bot.id);
  store.groups.addMember(group.id, "bot", bot.id);
  assert.deepEqual(store.groups.eventsAfter(group.id, latest.eventCursor, true).map(({ type }) => type),
    ["group.message.created", "group.members.changed", "group.run.state_changed", "group.members.changed"]);
  assert.deepEqual(store.groups.eventsAfter(group.id, latest.eventCursor).map(({ type }) => type),
    ["group.message.created", "group.run.state_changed"]);
});

test("a group snapshot retains the cursor before a concurrent message commit", async (t) => {
  const path = await tempDb(t);
  const store = new Store(path);
  const writer = new Store(path);
  t.after(() => { store.close(); writer.close(); });
  const group = store.groups.create("Shared room", localAdmin.userId);
  store.postGroup(group.id, "Before snapshot", [], null, "before", localAdmin);
  const page = store.conversations.page.bind(store.conversations);
  t.mock.method(store.conversations, "page", (id, before) => {
    const snapshot = page(id, before);
    writer.postGroup(group.id, "Concurrent message", [], null, "concurrent", localAdmin);
    return snapshot;
  });
  const snapshot = store.groupChatPage(group.id);
  assert.deepEqual(snapshot.messages.map(({ text }) => text), ["Before snapshot"]);
  assert.deepEqual(store.groups.eventsAfter(group.id, snapshot.eventCursor).map(({ message }) => message.text), ["Concurrent message"]);
});

test("schema v1 upgrades in place and migrated private submissions stay idempotent", async (t) => {
  const path = await tempDb(t);
  seedLegacyDatabase(path);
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
  const messages = store.conversations.messages("legacy-private");
  assert.deepEqual(messages.map(({ id, text, authorKind }) => [id, text, authorKind]), [
    ["input-legacy-run", "hello", "user"], ["reply-legacy-run", "old answer", "bot"],
  ]);
  const replay = store.enqueue("legacy-bot", "legacy-private", "hello", "old-key", localAdmin, { messageScoped: true });
  assert.equal(replay.created, false);
  assert.equal(replay.run.id, "legacy-run");
  const other = store.access.createUser("Other");
  assert.equal(store.visibleRun("legacy-run", { ...localAdmin, userId: other.id }), undefined);
  const assigned = store.computer("legacy-bot");
  assert.match(assigned.id, /^[0-9a-f-]{36}$/);
  store.close();
  store = new Store(path);
  assert.deepEqual(store.computer("legacy-bot"), assigned);
  assert.deepEqual(store.conversations.messages("legacy-private"), messages);
});

test("private conversation creation keys survive concurrent requests and restart", async (t) => {
  const path = await tempDb(t);
  const token = "idempotent-conversation-owner-fixture";

  async function start() {
    const store = new Store(path);
    const app = createApi({ store, token, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories(),
      runtime: { async execute() { assert.fail("Creating a conversation should not execute a run"); } } });
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    return { app, client: new HyperbotClient(address, token) };
  }

  let service = await start();
  t.after(() => service.app.close());
  const bot = await service.client.createBot("Writer", "Reply");
  const anotherBot = await service.client.createBot("Reader", "Reply");
  const recentOptions = { reuseExisting: true };
  const firstChats = await Promise.all(Array.from({ length: 3 }, () =>
    service.client.createConversation(anotherBot.id, undefined, recentOptions)));
  assert.deepEqual(firstChats, [firstChats[0], firstChats[0], firstChats[0]]);
  assert.deepEqual(await service.client.listConversations(anotherBot.id), [firstChats[0]]);
  const key = "create-task-conversation";
  const created = await Promise.all(Array.from({ length: 3 }, () => service.client.createConversation(bot.id, key)));
  assert.deepEqual(created, [created[0], created[0], created[0]]);
  assert.notEqual((await service.client.createConversation(anotherBot.id, key)).id, created[0].id);
  const newChat = await service.client.createConversation(bot.id);
  assert.notEqual(newChat.id, created[0].id);
  assert.deepEqual(await service.client.createConversation(bot.id, undefined, recentOptions), newChat);
  await assert.rejects(service.client.createConversation(bot.id, ""), { status: 400, code: "invalid_idempotency_key" });
  await service.app.close();

  service = await start();
  assert.deepEqual(await service.client.createConversation(bot.id, key), created[0]);
  assert.deepEqual(await service.client.createConversation(bot.id, undefined, recentOptions), newChat);
  assert.equal((await service.client.listConversations(bot.id)).length, 2);
});

test("the same conversation API sends private and group messages, scopes keys and replays authorized history", async (t) => {
  const store = new Store(":memory:");
  const token = "unified-conversation-owner-fixture";
  const app = createApi({ store, token, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories(),
    runtime: { async execute(request) { return { protocol: 1, runId: request.runId, output: `Reply from ${request.bot.name}` }; } } });
  t.after(() => app.close());
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const owner = new HyperbotClient(base, token);
  const groupApp = await owner.createApplication("Group reader", ["groups"]);
  const user = await owner.createUser("Group member");
  const member = new HyperbotClient(base, await owner.issueAppCredential(groupApp.id, user.id));
  const first = await owner.createBot("First", "Reply");
  const second = await owner.createBot("Second", "Reply");
  const privateChat = await owner.createConversation(first.id);
  const otherChat = await owner.createConversation(first.id);
  const group = await owner.createGroup("Shared room");
  for (const bot of [first, second]) await owner.addGroupMember(group.id, "bot", bot.id);
  await owner.addGroupMember(group.id, "user", user.id);
  assert.equal((await owner.conversation(privateChat.id)).kind, "private");
  assert.equal((await member.conversation(group.id)).kind, "group");
  assert.deepEqual((await owner.conversationMembers(privateChat.id)).map(({ kind, id, role }) => [kind, id, role]),
    [["user", localAdmin.userId, "owner"], ["bot", first.id, "member"]]);
  await assert.rejects(member.conversationMessages(privateChat.id), { status: 404 });
  await assert.rejects(member.conversationMembers(privateChat.id), { status: 404 });
  await assert.rejects(member.messageEvents(privateChat.id).next(), { status: 404 });
  await assert.rejects(member.conversationRunSnapshot(privateChat.id), { status: 403, code: "scope_required" });
  const botApp = await owner.createApplication("Bot reader", ["bots"]);
  const botReader = new HyperbotClient(base, await owner.issueAppCredential(botApp.id, user.id));
  await assert.rejects(botReader.conversationRunSnapshot(privateChat.id), { status: 404, code: "conversation_not_found" });

  const key = "same-key";
  const question = await owner.postMessage(privateChat.id, { input: "Private request" }, key);
  assert.equal(question.message.conversationId, privateChat.id);
  assert.equal(question.runs.length, 1);
  assert.equal((await owner.sendMessage(privateChat.id, "Private request", key)).id, question.runs[0].id);
  assert.equal((await owner.postMessage(privateChat.id, { input: "Private request" }, key)).message.id, question.message.id);
  await assert.rejects(owner.postMessage(privateChat.id, { input: "Changed request" }, key), { status: 409 });
  assert.notEqual((await owner.postMessage(otherChat.id, { input: "Other private request" }, key)).message.id, question.message.id);
  const direct = await owner.waitForRun(question.runs[0].id, undefined, AbortSignal.timeout(4_000));
  const page = await owner.conversationChat(privateChat.id);
  assert.deepEqual(page.messages.map(({ authorKind, text, runId }) => [authorKind, text, runId]),
    [["user", "Private request", null], ["bot", "Reply from First", direct.id]]);
  assert.deepEqual(page.runs.map(({ sourceMessageId, run }) => [sourceMessageId, run.id]), [[question.message.id, direct.id]]);
  const [privateReply] = page.messages.filter(({ authorKind }) => authorKind === "bot");
  await assert.rejects(owner.postMessage(otherChat.id, { input: "Cross-chat quote", replyToMessageId: privateReply.id },
    "cross-chat-quote"), { status: 404, code: "quoted_message_not_found" });
  await assert.rejects(owner.postMessage(privateChat.id, { input: "Invalid quote", replyToMessageId: {} },
    "invalid-quote"), { status: 400, code: "invalid_message_reference" });
  const privateFollowup = { input: "Follow up", replyToMessageId: privateReply.id };
  const quotedPrivate = await owner.postMessage(privateChat.id, privateFollowup, "quoted-private");
  assert.deepEqual(quotedPrivate.message.replyTo, { messageId: privateReply.id, authorName: first.name, text: privateReply.text });
  assert.deepEqual((await owner.postMessage(privateChat.id, privateFollowup, "quoted-private")).message, quotedPrivate.message);
  await assert.rejects(owner.postMessage(privateChat.id, { ...privateFollowup, replyToMessageId: question.message.id },
    "quoted-private"), { status: 409, code: "idempotency_conflict" });

  const groupInput = { input: "Group request", mentionedBotIds: [first.id, second.id] };
  const dispatch = await member.postMessage(group.id, groupInput, key);
  assert.equal(dispatch.message.conversationId, group.id);
  assert.equal(dispatch.runs.length, 2);
  const old = await member.postGroupMessage(group.id, groupInput, key);
  assert.equal(old.message.id, dispatch.message.id);
  assert.deepEqual(old.runs.map(({ id }) => id), dispatch.runs.map(({ id }) => id));
  await Promise.all(dispatch.runs.map(({ id }) => member.waitForRun(id, undefined, AbortSignal.timeout(4_000))));
  const groupPage = await member.conversationChat(group.id);
  assert.deepEqual(groupPage.messages.map(({ authorKind, text }) => [authorKind, text]).sort(), [
    ["bot", "Reply from First"], ["bot", "Reply from Second"], ["user", "Group request"],
  ]);
  const context = await member.groupRunContext(group.id, dispatch.runs[0].id);
  assert.deepEqual(context.source, old.message);
  assert.equal(context.reply.runId, dispatch.runs[0].id);
  assert.deepEqual(context.runs.map(({ id }) => id), dispatch.runs.map(({ id }) => id));
  const anotherGroup = await owner.createGroup("An unrelated room");
  await assert.rejects(owner.groupRunContext(anotherGroup.id, dispatch.runs[0].id), { status: 404 });
  await assert.rejects(owner.groupRunContext(group.id, direct.id), { status: 404 });
  await assert.rejects(member.conversationChat(group.id, question.message.id), { status: 400 });
  await assert.rejects(member.postGroupMessage(group.id, { input: "Cross-scope quote", replyToMessageId: question.message.id },
    "cross-scope-quote"), { status: 404, code: "quoted_message_not_found" });
  const stream = member.messageEvents(group.id, groupPage.eventCursor, AbortSignal.timeout(5_000));
  try {
    const next = stream.next();
    const input = { input: "Only for people", replyToMessageId: dispatch.message.id };
    const message = await owner.postMessage(group.id, input, "human-only");
    assert.deepEqual(message.runs, []);
    assert.deepEqual(message.message.replyTo, { messageId: dispatch.message.id, authorName: user.name, text: groupInput.input });
    assert.deepEqual((await owner.postGroupMessage(group.id, input, "human-only")).message.replyTo, message.message.replyTo);
    const { value: event } = await next;
    assert.equal(event.type, "conversation.message.created");
    assert.deepEqual(event.message, message.message);
    assert(event.id > groupPage.eventCursor);
    await owner.removeGroupMember(group.id, "user", user.id);
    assert.equal((await stream.next()).done, true);
    await assert.rejects(member.conversationChat(group.id), { status: 404 });
    await assert.rejects(member.groupRunContext(group.id, dispatch.runs[0].id), { status: 404 });
  } finally {
    await stream.return();
  }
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
  const dispatched = store.claim();
  assert.equal(dispatched.id, interrupted.childRunId);
  store.beginRunDispatch(dispatched);
  restart();
  assert.equal(store.getRun(interrupted.id).state, "interrupted");
  assert.equal(store.getRun(interrupted.childRunId).state, "interrupted");
  assert.equal(store.claim(), undefined);
  const stoppedChild = store.getRun(interrupted.childRunId);
  assert.equal(stoppedChild.error, "host_restarted");
  assert.equal(store.visibleRunSummary(stoppedChild.id, localAdmin).canRetryHandoff, true);
  assert.equal(store.executionContext(stoppedChild.id).handoff.output, "stage");
  const resumed = store.retryHandoff(stoppedChild.id, "retry-after-host-restart", localAdmin);
  assert.deepEqual([resumed.run.id, resumed.run.state, resumed.run.attempt], [stoppedChild.id, "queued", 1]);
  assert.equal(store.retryHandoff(stoppedChild.id, "retry-after-host-restart", localAdmin).created, false);
  const recoveredChild = store.claim();
  assert.equal(recoveredChild.id, stoppedChild.id);
  assert.equal(store.executionContext(recoveredChild.id).handoff.output, "stage");
  store.finish(recoveredChild.id, "succeeded", "recovered after restart", null);
  store.releaseRunLease(recoveredChild);
  assert.deepEqual(store.groups.messages(group.id).filter(({ runId }) => runId === stoppedChild.id).map(({ text }) => text),
    ["recovered after restart"]);
  assert.equal(store.getRun(interrupted.id).output, "recovered after restart");

  const cancellable = enqueue("Cancel the child");
  const stopped = store.cancelRun(cancellable, 0);
  assert.deepEqual(stopped.stopped.map(({ runId }) => runId), [cancellable.id, cancellable.childRunId]);
  assert.equal(store.getRun(cancellable.id).state, "cancelled");
  assert.equal(store.getRun(cancellable.childRunId).state, "cancelled");
  assert.equal(store.visibleRunSummary(cancellable.childRunId, localAdmin).canRetryHandoff, false);
  assert.deepEqual(store.cancelRun(cancellable).stopped, []);
  assert.equal(store.claim(), undefined);

  const uncertain = enqueue("Cancel an in-flight child write");
  const writingChild = store.claim();
  assert.equal(writingChild.id, uncertain.childRunId);
  store.startToolPause(writingChild.id, "confirm-publish", [{
    interruptId: "publish", callId: "publish", name: "publish_fixture", parameters: {},
    definition: { name: "publish_fixture", version: "1", description: "Publish an update", effect: "write", parameters: {} },
  }], Date.now() + 10_000);
  const [approval] = store.tools.calls(store.tools.pause(writingChild.id));
  store.resolveAction(store.actions.get(approval.id), { decision: "approve" });
  assert.equal(store.tools.beginCall(approval.id), true);
  assert.deepEqual(store.cancelRun(writingChild).stopped.map(({ runId }) => runId), [uncertain.id, writingChild.id]);
  for (const id of [uncertain.id, writingChild.id]) {
    const { state, error } = store.getRun(id);
    assert.deepEqual([state, error], ["interrupted", "tool_outcome_unknown"]);
  }
  assert(store.tools.hasUnknownCalls(writingChild.id));
  store.releaseRunLease(writingChild);
  assert.equal(store.retryHandoff(writingChild.id, "unsafe-retry", localAdmin), "unavailable");

  const reversible = enqueue("Retry after a model failure");
  const failedChild = store.claim();
  assert.equal(failedChild.id, reversible.childRunId);
  store.finish(failedChild.id, "failed", null, "execution_failed");
  assert.equal(store.visibleRunSummary(failedChild.id, localAdmin).canRetryHandoff, true);
  const retry = store.retryHandoff(failedChild.id, "safe-retry", localAdmin, 0);
  assert.deepEqual([retry.run.id, retry.run.state, retry.run.attempt], [failedChild.id, "queued", 1]);
  assert.equal(store.claim(), undefined);
  store.releaseRunLease(failedChild);
  const nextAttempt = store.claim();
  assert.deepEqual([nextAttempt.id, nextAttempt.attempt], [failedChild.id, 1]);
  store.finish(nextAttempt.id, "failed", null, "execution_failed");
  store.releaseRunLease(nextAttempt);
  const stale = store.retryHandoff(failedChild.id, "lost-receipt", localAdmin, 0);
  assert.deepEqual([stale.created, stale.run.state, stale.run.attempt], [false, "failed", 1]);
  assert.equal(store.getRun(reversible.id).attempt, 1);
  assert.equal(store.claim(), undefined);
  const secondRetry = store.retryHandoff(failedChild.id, "observed-new-failure", localAdmin, 1);
  assert.deepEqual([secondRetry.created, secondRetry.run.attempt], [true, 2]);
  const secondClaim = store.claim();
  store.finish(secondClaim.id, "succeeded", "recovered", null);
  store.releaseRunLease(secondClaim);
  assert.equal(store.getRun(reversible.id).output, "recovered");
});

test("disabling an application closes its stream and rejects its pending execution and publication", async (t) => {
  const store = new Store(":memory:");
  const ownerToken = "local-admin-test-token-one";
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  const executed = [];
  const cancelled = [];
  const app = createApi({
    store, token: ownerToken, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories(),
    runtime: {
      async execute(request) {
        executed.push(request.runId);
        started.resolve();
        await pending.promise;
        return { protocol: 1, runId: request.runId, output: "must not publish" };
      },
      async cancel(runId) { cancelled.push(runId); },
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

  for (const job of [active, queued]) {
    const result = await seeing.waitForRun(job.id, undefined, AbortSignal.timeout(4_000));
    assert.equal(result.state, "failed");
    assert.equal(result.error, "execution_authorization_revoked");
  }
  assert.deepEqual(cancelled, [active.id]);
  pending.resolve();
  assert.deepEqual(executed, [active.id]);
  assert.deepEqual((await seeing.listGroupMessages(group.id)).map(({ authorKind }) => authorKind), ["user", "user"]);
});

test("removing a group member ends affected executions and handoffs even if they rejoin", async (t) => {
  const store = new Store(":memory:");
  const token = "group-revocation-owner-fixture";
  const active = Promise.withResolvers();
  const started = Promise.withResolvers();
  const cancelled = [];
  const resumed = [];
  const app = createApi({ store, token, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories(),
    runtime: {
      async execute(request) {
        const { runId, input, handoff } = request;
        if (input === "Active") {
          started.resolve(runId);
          await active.promise;
        }
        if (handoff || input === "Wait for member") {
          assert(request.tools?.some(({ name }) => name === "ask_user"));
          return { protocol: 1, runId, continuation: runId, tools: [
            { interruptId: "ask", callId: "one", name: "ask_user", parameters: { question: "Continue?" } },
          ] };
        }
        return { protocol: 1, runId, output: "Finished " + input };
      },
      async resume(runId) { resumed.push(runId); return { protocol: 1, runId, output: "Resumed" }; },
      async cancel(runId) { cancelled.push(runId); },
    },
  });
  t.after(async () => { active.resolve(); await app.close(); });
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const owner = new HyperbotClient(base, token);
  const group = await owner.createGroup("Membership changes");
  const other = await owner.createGroup("Unaffected");
  const source = await owner.createBot("Source", "Prepare the handoff.");
  const target = await owner.createBot("Target", "Ask before publishing.");
  await owner.setBotTool(target.id, "ask_user", true);
  await owner.addGroupMember(group.id, "bot", source.id);
  await owner.addGroupMember(group.id, "bot", target.id);
  await owner.addGroupMember(other.id, "bot", source.id);
  const member = await owner.createUser("Member");
  const memberApp = await owner.createApplication("Group chat", ["groups"]);
  const peerKey = await owner.issueAppCredential(memberApp.id, member.id);
  const peer = new HyperbotClient(base, peerKey);
  await owner.addGroupMember(group.id, "user", member.id);

  async function send(client, room, bot, input, key, handoffBotId) {
    const { runs: [run] } = await client.postGroupMessage(room.id, {
      input, mentionedBotIds: [bot.id], handoffBotId,
    }, key);
    return run;
  }

  async function waitForState(id, state) {
    for await (const event of owner.events(id, 0, AbortSignal.timeout(5_000))) {
      if (event.state === state) return owner.getRun(id);
    }
    assert.fail("Run did not reach " + state);
  }

  const root = await send(owner, group, source, "Handoff", "handoff", target.id);
  const { childRunId } = await waitForState(root.id, "waiting_child");
  await waitForState(childRunId, "waiting_user");
  const [handoffAction] = await owner.listActions(childRunId);
  const running = await send(owner, group, source, "Active", "active");
  assert.equal(await started.promise, running.id);
  const queued = await send(owner, group, source, "Queued", "queued");
  const outside = await send(owner, other, source, "Outside", "outside");
  await owner.removeGroupMember(group.id, "bot", source.id);
  await owner.addGroupMember(group.id, "bot", source.id);
  const finish = (id) => owner.waitForRun(id, undefined, AbortSignal.timeout(5_000));
  for (const id of [root.id, childRunId, running.id, queued.id]) {
    const run = await finish(id);
    assert.deepEqual([run.state, run.error], ["failed", "execution_authorization_revoked"]);
  }
  assert.deepEqual(new Set(cancelled), new Set([childRunId, running.id]));
  await assert.rejects(owner.resolveAction(handoffAction.id, { decision: "answer", text: "Continue" }), { status: 409 });
  active.resolve();
  assert.equal((await finish(outside.id)).output, "Finished Outside");
  assert.deepEqual((await owner.listGroupMessages(group.id)).filter(({ authorKind }) => authorKind === "bot"), []);

  const peerRun = await send(peer, group, target, "Wait for member", "peer");
  await waitForState(peerRun.id, "waiting_user");
  const [memberAction] = await peer.listActions(peerRun.id);
  const { eventCursor } = await peer.groupChat(group.id);
  const openFeed = await fetch(`${base}/v1/groups/${group.id}/events?include=members`, {
    headers: { authorization: `Bearer ${peerKey}`, "last-event-id": String(eventCursor) },
    signal: AbortSignal.timeout(5_000),
  });
  const reader = openFeed.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), ": connected\n\n");
  await owner.removeGroupMember(group.id, "user", member.id);
  assert.equal((await reader.read()).done, true);
  await assert.rejects(peer.listGroupMessages(group.id), { status: 404 });
  await owner.addGroupMember(group.id, "user", member.id);
  assert.equal((await finish(peerRun.id)).error, "execution_authorization_revoked");
  assert(cancelled.includes(peerRun.id));
  await assert.rejects(peer.resolveAction(memberAction.id, { decision: "answer", text: "Continue" }), { status: 409 });
  const next = await send(peer, group, target, "New task", "new");
  assert.equal((await finish(next.id)).output, "Finished New task");
  assert.deepEqual(resumed, []);
});

test("conversation, group and run message inputs accept up to the shared 64k host-execution limit", async (t) => {
  const store = new Store(":memory:");
  const token = "message-input-limit-owner-fixture";
  const app = createApi({ store, token, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories(),
    runtime: { async execute(request) { return { protocol: 1, runId: request.runId, output: "Reply" }; } } });
  t.after(() => app.close());
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const owner = new HyperbotClient(base, token);
  const bot = await owner.createBot("Reader", "Reply");
  const privateChat = await owner.createConversation(bot.id);
  const group = await owner.createGroup("Shared room");
  await owner.addGroupMember(group.id, "bot", bot.id);
  const atLimit = "a".repeat(hostExecutionInputLimit);
  const overLimit = "a".repeat(hostExecutionInputLimit + 1);
  assert.equal(hostExecutionInputLimit, 64_000);

  const accepted = await owner.sendMessage(privateChat.id, atLimit, "private-at-limit");
  assert.equal(accepted.input, atLimit);
  await assert.rejects(owner.sendMessage(privateChat.id, overLimit, "private-over-limit"),
    { status: 400, code: "invalid_run_or_idempotency_key" });

  const run = await owner.createRun(bot.id, atLimit, "run-at-limit");
  assert.equal(run.input, atLimit);
  await assert.rejects(owner.createRun(bot.id, overLimit, "run-over-limit"),
    { status: 400, code: "invalid_run_or_idempotency_key" });

  const dispatch = await owner.postMessage(group.id, { input: atLimit, mentionedBotIds: [bot.id] }, "group-at-limit");
  assert.equal(dispatch.message.text, atLimit);
  await assert.rejects(owner.postMessage(group.id, { input: overLimit, mentionedBotIds: [bot.id] }, "group-over-limit"),
    { status: 400, code: "invalid_message_or_idempotency_key" });
});

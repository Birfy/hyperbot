import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { localAdmin } from "../packages/persistence/dist/access.js";
import { createApi } from "../packages/http/dist/api.js";
import { Sqlite } from "../packages/persistence/dist/database.js";
import { Store } from "../packages/persistence/dist/store.js";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { HyperbotClient, HyperbotHttpError } from "../packages/sdk/dist/index.js";
import { EventUpdates, eventServices } from "../packages/events/dist/index.js";
import { activatePlugins } from "../packages/runtime/dist/index.js";
import { persistenceServices, runtimePersistencePlugin, sqliteStatePlugins } from "../packages/persistence/dist/index.js";
import { FeatureSwitches } from "../packages/persistence/dist/features.js";

test("SDK reports safe typed errors for malformed HTTP bodies and event frames", async (t) => {
  const marker = "unexpected upstream output for fake credential";
  const responses = new Map([
    ["no-json", [502, "<html>upstream unavailable</html>", "request_failed", undefined]],
    ["null", [502, "null", "request_failed", undefined]],
    ["wrong-types", [503, JSON.stringify({ error: [marker], feature: { marker } }), "request_failed", undefined]],
    ["unsafe-text", [502, JSON.stringify({ error: marker }), "request_failed", undefined]],
    ["bad-success", [200, marker, "invalid_response", undefined]],
    ["no-result", [200, "null", "invalid_response", undefined]],
    ["known", [503, '{"error":"capability_unavailable","feature":"desktop-cua"}', "capability_unavailable", "desktop-cua"]],
  ]);
  const server = createServer((request, response) => {
    if (request.url.endsWith("/events")) {
      response.writeHead(200, { "content-type": "text/event-stream" }).end(`data: ${marker}\n\n`);
      return;
    }
    const [status, body] = responses.get(request.url.split("/").at(-1));
    response.writeHead(status, { "content-type": "application/json" }).end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const client = new HyperbotClient(`http://127.0.0.1:${server.address().port}`, "fixture");
  for (const [runId, [status, , code, feature]] of responses) {
    await assert.rejects(client.getRun(runId), (error) => {
      assert(error instanceof HyperbotHttpError);
      assert.deepEqual([error.status, error.code, error.feature], [status === 200 ? 502 : status, code, feature]);
      assert(!error.message.includes(marker));
      return true;
    });
  }
  await assert.rejects(client.events("malformed").next(),
    (error) => error instanceof HyperbotHttpError && error.status === 502 && error.code === "invalid_response" && !error.message.includes(marker));
});

test("host SDK honors proxy prefixes, deadlines and caller cancellation", { timeout: 5_000 }, async (t) => {
  const server = createServer((request, response) => {
    assert.equal(request.headers.authorization, "Bearer fixture");
    if (request.url === "/proxy/v1/host-executions/work/events") {
      assert.equal(request.headers["last-event-id"], "7");
      assert.equal(request.headers.accept, "text/event-stream");
      response.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
      const timer = setTimeout(() => {
        response.end('id: 8\r\ndata: {"id": 8,\r\ndata: "type":"run.state_changed"}\r\n\r\n');
      }, 400);
      response.on("close", () => clearTimeout(timer));
      return;
    }
    assert.match(request.url, /^\/proxy\/v1\/host-executions\/work(?:\/cancel)?$/);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const client = new HyperbotClient(`http://127.0.0.1:${server.address().port}/proxy`, "fixture", {
    fetch: (url, init) => fetch(url, init), requestTimeoutMs: 200,
  });
  assert.deepEqual(await Array.fromAsync(client.hostExecutionEvents("work", 7)), [{ id: 8, type: "run.state_changed" }]);
  await assert.rejects(client.getHostExecution("work"), { name: "TimeoutError" });
  const controller = new AbortController();
  const cancellation = client.cancelHostExecution("work", 0, controller.signal);
  controller.abort(new Error("stop request"));
  await assert.rejects(cancellation, /stop request/);
});

test("SDK wait resumes from the last delivered event after a transient disconnect", { timeout: 8_000 }, async (t) => {
  const firstEvent = { id: 11, type: "run.state_changed", runId: "fixture", state: "running" };
  const terminalEvent = { ...firstEvent, id: 12, state: "succeeded" };
  const result = { id: "fixture", state: "succeeded", output: "Recovered." };
  const cursors = [];
  let snapshotRequests = 0;
  let unavailableRequests = 0;
  const abort = new AbortController();
  let firstStream;
  const server = createServer((request, response) => {
    if (request.url === "/v1/runs/forbidden/events") {
      response.writeHead(403, { "content-type": "application/json" }).end('{"error":"scope_required"}');
      return;
    }
    if (request.url === "/v1/runs/unavailable/events" || request.url === "/v1/runs/aborted/events") {
      unavailableRequests++;
      response.writeHead(503, { "content-type": "application/json" }).end('{"error":"server_shutting_down"}');
      if (request.url.includes("/aborted/")) setTimeout(() => abort.abort(new Error("stop waiting")), 25);
      return;
    }
    if (request.url.endsWith("/events")) {
      const cursor = Number(request.headers["last-event-id"]);
      cursors.push(cursor);
      if (cursors.length === 2) {
        response.writeHead(503, { "content-type": "application/json" }).end('{"error":"server_shutting_down"}');
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (!cursor) {
        firstStream = response;
        response.write(`id: ${firstEvent.id}\ndata: ${JSON.stringify(firstEvent)}\n\n`);
        return;
      }
      for (const event of [firstEvent, terminalEvent].filter(({ id }) => id >= cursor)) {
        response.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      response.end();
      return;
    }
    if (++snapshotRequests === 1) {
      response.writeHead(503, { "content-type": "application/json" }).end('{"error":"server_shutting_down"}');
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const client = new HyperbotClient(`http://127.0.0.1:${server.address().port}`, "fixture");
  const received = [];
  const onEvent = (event) => {
    received.push(event);
    if (event.id === firstEvent.id) firstStream.destroy();
  };
  assert.deepEqual(await client.waitForRun(result.id, onEvent, AbortSignal.timeout(5_000)), result);
  assert.deepEqual(received, [firstEvent, terminalEvent]);
  assert.deepEqual(cursors, [0, 11, 11, 12, 12]);
  assert.equal(snapshotRequests, 2);
  await assert.rejects(client.waitForRun("forbidden"), { status: 403, code: "scope_required" });
  await assert.rejects(client.waitForRun("unavailable"), { status: 503, code: "server_shutting_down" });
  assert.equal(unavailableRequests, 4);
  await assert.rejects(client.waitForRun("aborted", undefined, abort.signal), /stop waiting/);
  assert.equal(unavailableRequests, 5);
  const callbackFailure = new TypeError("caller handler failed");
  await assert.rejects(client.waitForRun(result.id, () => { throw callbackFailure; }), (error) => error === callbackFailure);
  assert.equal(cursors.length, 6);
});

test("event wakeups publish each changed topic after commit and discard a rolled-back transaction", (t) => {
  const observed = [];
  const db = new Sqlite(":memory:", undefined, {
    subscribe() { throw new Error("No subscriber expected"); },
    notify(topic) {
      assert.equal(db.isTransaction, false);
      observed.push({ topic, values: db.all("SELECT value FROM fixture").map(({ value }) => value) });
    },
  });
  t.after(() => db.close());
  db.exec("CREATE TABLE fixture (value TEXT)");
  assert.throws(() => db.transaction(() => {
    db.prepare("INSERT INTO fixture VALUES ('discarded')").run();
    db.eventChanged("group:discarded");
    throw new Error("rollback");
  }), /rollback/);
  assert.deepEqual(observed, []);
  db.transaction(() => {
    db.prepare("INSERT INTO fixture VALUES ('committed')").run();
    db.eventChanged("run:one");
    db.eventChanged("run:one");
    db.eventChanged("conversation:one");
    assert.deepEqual(observed, []);
  });
  assert.deepEqual(observed, [
    { topic: "run:one", values: ["committed"] },
    { topic: "conversation:one", values: ["committed"] },
  ]);
});

test("event transport failures preserve committed writes and leave a bounded poll", async (t) => {
  const db = new Sqlite(":memory:", undefined, {
    subscribe() { throw new Error("Listener unavailable"); },
    notify(topic) {
      if (topic === "runs") throw new Error("Synchronous failure");
      return Promise.reject(new Error("Asynchronous failure"));
    },
  });
  t.after(() => db.close());
  db.exec("CREATE TABLE fixture (value TEXT)");
  db.transaction(() => {
    db.prepare("INSERT INTO fixture VALUES ('durable')").run();
    db.eventChanged("runs");
    db.eventChanged("actions");
  });
  const signal = AbortSignal.timeout(3_000);
  await db.eventUpdates.wait("runs", signal, 25);
  assert.equal(signal.aborted, false);
  assert.equal(db.get("SELECT value FROM fixture").value, "durable");

  let disposed = 0;
  const updates = new EventUpdates({
    subscribe(_topic, wake) { wake(); return () => disposed++; },
    notify() {},
  });
  await updates.wait("runs", signal, 3_000);
  assert.equal(disposed, 1);
});

test("run, conversation and group streams wake on local commits and replay commits from another connection", { timeout: 12_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-event-updates-"));
  const path = join(directory, "test.sqlite");
  const bus = new EventEmitter();
  const host = await activatePlugins([
    runtimePersistencePlugin(path, new FeatureSwitches()), ...sqliteStatePlugins,
    { id: "fixture-event-transport", version: "1", provides: [eventServices.transport], activate(context) {
      context.provide(eventServices.transport, {
        subscribe(topic, wake) { bus.on(topic, wake); return () => bus.off(topic, wake); },
        notify(topic) { bus.emit(topic); },
      });
    } },
  ], [persistenceServices.store], "required");
  const store = host.require(persistenceServices.store);
  const outside = new Store(path);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const signal = new AbortController();
  let firstAutomation = true;
  const runtime = {
    async execute({ runId, input }) {
      if (input === "Retry a completed attempt." && firstAutomation) {
        firstAutomation = false;
        throw new Error("First attempt failed");
      }
      started.resolve();
      await release.promise;
      return { protocol: 1, runId, output: "Finished." };
    },
  };
  const token = "sse-notifications-test-token";
  const app = createApi({ store, runtime, token, memories: store, closeStoreOnClose: false,
    compressor: new RecentTurns(), retriever: new KeywordMemories() });
  t.after(async () => {
    release.resolve();
    signal.abort();
    try { await app.close(); }
    finally {
      outside.close();
      await host.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  const waiters = new Map();
  const originalWait = store.eventUpdates.wait;
  let localOnly = true;
  t.mock.method(store.eventUpdates, "wait", function (topic, signal, timeoutMs) {
    const waiting = originalWait.call(this, topic, signal, localOnly ? 25_000 : timeoutMs);
    waiters.get(topic)?.resolve();
    return waiting;
  });
  function observe(topic, stream) {
    const listening = Promise.withResolvers();
    waiters.set(topic, listening);
    return { ready: listening.promise, next: stream.next() };
  }

  const client = new HyperbotClient(await app.listen({ host: "127.0.0.1", port: 0 }), token);
  const group = await client.createGroup("Updates");
  const bot = await client.createBot("Bot", "Wait for the test handoff.");
  const conversation = await client.createConversation(bot.id);
  const emptyConversation = await client.createConversation(bot.id);
  const run = await client.sendMessage(conversation.id, "Wait for completion.", randomUUID());
  await started.promise;
  const running = store.eventsAfter(run.id, 0).at(-1);
  assert.equal(running?.state, "running");
  assert.deepEqual(await client.conversationRunSnapshot(emptyConversation.id), { runs: [], eventCursor: 0 });
  const snapshot = await client.conversationRunSnapshot(conversation.id);
  assert.deepEqual(snapshot, { runs: await client.listRuns(conversation.id), eventCursor: running.id });

  const runStream = client.events(run.id, running.id, signal.signal);
  const conversationStream = client.conversationEvents(conversation.id, snapshot.eventCursor, signal.signal);
  const allRunEvents = client.runEvents({}, running.id, signal.signal);
  const groupStream = client.groupEvents(group.id, 0, signal.signal);
  const runUpdate = observe(`run:${run.id}`, runStream);
  const conversationUpdate = observe(`conversation:${conversation.id}`, conversationStream);
  const groupUpdate = observe(`group:${group.id}`, groupStream);
  const feedUpdate = observe("runs", allRunEvents);
  await Promise.all([runUpdate.ready, conversationUpdate.ready, groupUpdate.ready, feedUpdate.ready]);
  const dispatch = await client.postGroupMessage(group.id, { input: "In-process commit." }, randomUUID());
  release.resolve();
  const [runEvent, conversationEvent, groupEvent, feedEvent] = await Promise.all([runUpdate.next, conversationUpdate.next, groupUpdate.next, feedUpdate.next]);
  assert.equal(runEvent.value.state, "succeeded");
  assert.deepEqual(conversationEvent.value, runEvent.value);
  assert.deepEqual(feedEvent.value, runEvent.value);
  await allRunEvents.return();
  assert.equal(groupEvent.value.message.id, dispatch.message.id);
  assert.equal((await runStream.next()).done, true);
  await conversationStream.return();
  await groupStream.return();

  localOnly = false;
  const resumed = client.groupEvents(group.id, groupEvent.value.id, signal.signal);
  const afterReconnect = observe(`group:${group.id}`, resumed);
  await afterReconnect.ready;
  const external = outside.postGroup(group.id, "Commit on another SQLite connection.", [], null, randomUUID(), localAdmin);
  const { value: replay } = await afterReconnect.next;
  assert(replay.id > groupEvent.value.id);
  assert.equal(replay.message.id, external.dispatch.message.id);
  await resumed.return();

  const schedule = await client.createSchedule({
    botId: bot.id, name: "Retry stream", instruction: "Retry a completed attempt.",
    startAtLocal: "2099-01-01T00:00", timeZone: "UTC", cadence: "once",
  });
  const { runId } = await client.runScheduleNow(schedule.id, randomUUID());
  const failed = await client.waitForRun(runId, undefined, signal.signal);
  assert.equal(failed.state, "failed");
  const terminal = store.eventsAfter(runId, 0).at(-1);
  assert.equal((await client.events(runId, terminal.id, signal.signal).next()).done, true);
  localOnly = true;
  const following = client.events(runId, terminal.id, signal.signal, { follow: true });
  const retryUpdate = observe(`run:${runId}`, following);
  await retryUpdate.ready;
  await client.retryAutomation(runId, randomUUID(), 0);
  const { value: queued } = await retryUpdate.next;
  assert.deepEqual([queued.runId, queued.state, queued.attempt], [runId, "queued", 1]);
  assert(queued.id > terminal.id);
  await following.return();
});


test("a run event feed replays scoped events and preserves group and application isolation", { timeout: 12_000 }, async (t) => {
  const store = new Store(":memory:");
  const token = "run-event-feed-owner-fixture";
  const runtime = { async execute({ runId, input }, target) {
    if (input === "Second visible task") {
      for (let index = 0; index < 125; index++) target.onOutput("Segment ");
    }
    return { protocol: 1, runId, output: "Handled." };
  } };
  const app = createApi({ store, runtime, token, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories() });
  t.after(() => app.close());
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const owner = new HyperbotClient(origin, token);
  const groupApp = await owner.createApplication("Feed reader", ["groups"]);
  const member = await owner.createUser("Group reader");
  const reader = new HyperbotClient(origin, await owner.issueAppCredential(groupApp.id, member.id));
  const bot = await owner.createBot("Feed Bot", "Complete tasks.");
  const privateChat = await owner.createConversation(bot.id);
  const room = await owner.createGroup("Visible room");
  const otherRoom = await owner.createGroup("Other room");
  await owner.addGroupMember(room.id, "user", member.id);
  for (const group of [room, otherRoom]) await owner.addGroupMember(group.id, "bot", bot.id);
  assert((await reader.capabilities()).features.includes("run-event-feed"));
  assert((await reader.capabilities()).features.includes("conversation-run-events"));

  const direct = await owner.sendMessage(privateChat.id, "Private task", randomUUID());
  await owner.waitForRun(direct.id, undefined, AbortSignal.timeout(5_000));
  const { runs: [other] } = await owner.postGroupMessage(otherRoom.id, { input: "Other group's task", mentionedBotIds: [bot.id] }, randomUUID());
  await owner.waitForRun(other.id, undefined, AbortSignal.timeout(5_000));
  const { runs: [first] } = await owner.postGroupMessage(room.id, { input: "First visible task", mentionedBotIds: [bot.id] }, randomUUID());
  await reader.waitForRun(first.id, undefined, AbortSignal.timeout(5_000));
  const hiddenLater = await owner.sendMessage(privateChat.id, "Private task after the visible commit", randomUUID());
  await owner.waitForRun(hiddenLater.id, undefined, AbortSignal.timeout(5_000));
  assert.equal((await reader.runs()).eventCursor, undefined);
  const snapshot = await reader.runs({ includeEventCursor: true });
  assert.deepEqual(snapshot.items.map(({ run }) => run.id), [first.id]);
  const { runs: [second] } = await owner.postGroupMessage(room.id, { input: "Second visible task", mentionedBotIds: [bot.id] }, randomUUID());
  await reader.waitForRun(second.id, undefined, AbortSignal.timeout(5_000));

  async function throughRun(client, filter, run, cursor = 0) {
    const seen = [];
    for await (const event of client.runEvents(filter, cursor, AbortSignal.timeout(5_000))) {
      seen.push(event);
      if (event.runId === run.id && event.type === "run.state_changed" && event.state === "succeeded") return seen;
    }
    assert.fail("Expected a terminal event before the stream ended");
  }
  const privateEvents = await throughRun(owner, { conversationId: privateChat.id }, direct);
  assert.deepEqual(privateEvents, await Array.fromAsync(owner.events(direct.id)));
  const groupEvents = await throughRun(reader, {}, second);
  const visibleIds = [...new Set(groupEvents.map(({ runId }) => runId))];
  assert.deepEqual(visibleIds, [first.id, second.id]);
  assert.equal(groupEvents.filter((event) => event.type === "run.output_changed" && event.change.delta !== null).length, 125);
  assert(!groupEvents.some(({ type }) => type === "run.delivery_changed"));
  const ownerGroupEvents = await throughRun(owner, { conversationId: room.id }, second);
  assert(ownerGroupEvents.some(({ type, runId }) => type === "run.delivery_changed" && runId === first.id));
  const firstEvents = await throughRun(reader, { runId: first.id, conversationId: room.id }, first);
  assert.deepEqual(firstEvents, groupEvents.filter(({ runId }) => runId === first.id));
  assert.equal(snapshot.eventCursor, firstEvents.at(-1).id);
  const replay = await throughRun(reader, { conversationId: room.id }, second, snapshot.eventCursor);
  assert.deepEqual(replay, groupEvents.filter(({ runId }) => runId === second.id));
  const secondEvents = groupEvents.filter(({ runId }) => runId === second.id);
  assert(secondEvents.length > 100);
  assert.deepEqual(await Array.fromAsync(reader.events(second.id, 0, AbortSignal.timeout(5_000))), secondEvents);
  const page = store.runEventPage(second.id, 0);
  assert.equal(page.more, true);
  assert.deepEqual(page.events, secondEvents.slice(0, 100));
  assert.deepEqual(await Array.fromAsync(reader.events(second.id, page.events.at(-1).id, AbortSignal.timeout(5_000))), secondEvents.slice(100));
  let clock = Date.now();
  const realPage = store.runEventPage.bind(store);
  const frozenTime = t.mock.method(Date, "now", () => clock);
  const delayedPage = t.mock.method(store, "runEventPage", (...args) => {
    const window = realPage(...args);
    clock += 26_000;
    return window;
  });
  try {
    assert.deepEqual(await Array.fromAsync(reader.events(second.id, 0, AbortSignal.timeout(5_000))), secondEvents);
  } finally {
    delayedPage.mock.restore();
    frozenTime.mock.restore();
  }
  const conversationEvents = [];
  for await (const event of reader.conversationEvents(room.id, snapshot.eventCursor, AbortSignal.timeout(5_000))) {
    conversationEvents.push(event);
    if (event.id === secondEvents.at(-1).id) break;
  }
  assert.deepEqual(conversationEvents, secondEvents);
  await assert.rejects(reader.runEvents({ runId: direct.id }).next(), { status: 404, code: "run_not_found" });
  await assert.rejects(reader.runEvents({ conversationId: otherRoom.id }).next(), { status: 404, code: "conversation_not_found" });
  await assert.rejects(reader.runEvents({ runId: "invalid/id" }).next(), { status: 400, code: "invalid_event_filter" });
  await assert.rejects(reader.runEvents({}, -1).next(), { status: 400, code: "invalid_event_cursor" });

  const cursor = replay.at(-1).id;
  const live = reader.runEvents({}, cursor, AbortSignal.timeout(5_000));
  const scoped = reader.runEvents({ conversationId: room.id }, cursor, AbortSignal.timeout(5_000));
  const conversation = reader.conversationEvents(room.id, cursor, AbortSignal.timeout(5_000));
  try {
    const next = live.next();
    const closes = scoped.next().then(({ done }) => done, (error) => {
      assert.equal(error.status, 404);
      return true;
    });
    const conversationCloses = conversation.next().then(({ done }) => done, (error) => {
      assert.deepEqual([error.status, error.code], [404, "conversation_not_found"]);
      return true;
    });
    await owner.removeGroupMember(room.id, "user", member.id);
    await owner.addGroupMember(otherRoom.id, "user", member.id);
    await owner.postGroupMessage(room.id, { input: "No longer visible", mentionedBotIds: [bot.id] }, randomUUID());
    const { runs: [visible] } = await owner.postGroupMessage(otherRoom.id, { input: "Still visible", mentionedBotIds: [bot.id] }, randomUUID());
    assert.equal((await next).value.runId, visible.id);
    // A filtered connection either closes after revocation or is refused if revocation wins the request race.
    assert.equal(await closes, true);
    assert.equal(await conversationCloses, true);
    await assert.rejects(reader.runEvents({ conversationId: room.id }, cursor).next(),
      { status: 404, code: "conversation_not_found" });
  } finally {
    await live.return();
    await scoped.return();
    await conversation.return();
  }
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { localAdmin } from "../apps/server/dist/access.js";
import { createApi } from "../apps/server/dist/api.js";
import { Sqlite } from "../apps/server/dist/database.js";
import { Store } from "../apps/server/dist/store.js";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";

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
  const db = new Sqlite(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE fixture (value TEXT)");
  const observed = [];
  t.mock.method(db.eventUpdates, "notify", (topic) => {
    assert.equal(db.isTransaction, false);
    observed.push({ topic, values: db.all("SELECT value FROM fixture").map(({ value }) => value) });
  });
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

test("run, conversation and group streams wake on local commits and replay commits from another connection", { timeout: 12_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-event-updates-"));
  const path = join(directory, "test.sqlite");
  const store = new Store(path);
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
  const app = createApi({ store, runtime, token, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories() });
  t.after(async () => {
    release.resolve();
    signal.abort();
    try { await app.close(); }
    finally {
      outside.close();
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
  const run = await client.sendMessage(conversation.id, "Wait for completion.", randomUUID());
  await started.promise;
  const running = store.eventsAfter(run.id, 0).at(-1);
  assert.equal(running?.state, "running");

  const runStream = client.events(run.id, running.id, signal.signal);
  const conversationStream = client.conversationEvents(conversation.id, running.id, signal.signal);
  const groupStream = client.groupEvents(group.id, 0, signal.signal);
  const runUpdate = observe(`run:${run.id}`, runStream);
  const conversationUpdate = observe(`conversation:${conversation.id}`, conversationStream);
  const groupUpdate = observe(`group:${group.id}`, groupStream);
  await Promise.all([runUpdate.ready, conversationUpdate.ready, groupUpdate.ready]);
  const dispatch = await client.postGroupMessage(group.id, { input: "In-process commit." }, randomUUID());
  release.resolve();
  const [runEvent, conversationEvent, groupEvent] = await Promise.all([runUpdate.next, conversationUpdate.next, groupUpdate.next]);
  assert.equal(runEvent.value.state, "succeeded");
  assert.deepEqual(conversationEvent.value, runEvent.value);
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

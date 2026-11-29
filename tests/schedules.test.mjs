import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { createApi } from "../packages/http/dist/api.js";
import { localAdmin } from "../packages/persistence/dist/access.js";
import { nextScheduledAt, validWallClock } from "../packages/persistence/dist/schedules.js";
import { Store } from "../packages/persistence/dist/store.js";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";

const ms = (value) => Date.parse(value);
const iso = (value) => new Date(value).toISOString();

test("an asynchronous schedule provider cannot overlap, enqueue stale candidates or dispatch after close", { timeout: 10_000 }, async (t) => {
  let now = ms("2027-01-07T00:00Z");
  const store = new Store(":memory:");
  const token = "async-schedule-test-credential";
  const polled = Promise.withResolvers();
  const latePoll = Promise.withResolvers();
  const due = Promise.withResolvers();
  const late = Promise.withResolvers();
  let count = 0;
  const app = createApi({
    store, token, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories(), logger: false,
    clock: () => now, schedulePollMs: 10,
    scheduleSource: { due(timestamp, signal) {
      if (timestamp < ms("2027-01-07T00:01Z")) return [];
      count++;
      if (count === 1) { polled.resolve(signal); return due.promise; }
      latePoll.resolve(signal);
      return late.promise;
    } },
    runtime: { async execute({ runId }) { return { protocol: 1, runId, output: "ready" }; } },
  });
  t.after(async () => {
    due.resolve([]);
    late.resolve([]);
    await app.close();
  });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  const client = new HyperbotClient(address, token);
  const bot = await client.createBot("Report", "Summarize.");
  const spec = { botId: bot.id, instruction: "Report", startAtLocal: "2027-01-07T00:01", timeZone: "UTC", cadence: "once" };
  const denied = await client.createSchedule({ ...spec, name: "Disable while selecting" });
  const accepted = await client.createSchedule({ ...spec, name: "Run once" });
  const future = await client.createSchedule({ ...spec, name: "Still in the future", startAtLocal: "2027-01-07T00:02" });
  now = ms("2027-01-07T00:01Z");
  const signal = await polled.promise;
  await client.setScheduleEnabled(denied.id, false);
  await sleep(35);
  assert.equal(count, 1);
  assert(!signal.aborted);
  due.resolve([denied, accepted, accepted, future, { id: "unknown" }]);
  const deadline = AbortSignal.timeout(5_000);
  let history;
  do {
    history = await client.scheduleHistory(accepted.id);
    if (!history.length) await sleep(15, undefined, { signal: deadline });
  } while (!history.length);
  assert.equal(history.length, 1);
  assert.equal(history[0].mode, "automatic");
  assert.deepEqual(await client.scheduleHistory(denied.id), []);
  assert.deepEqual(await client.scheduleHistory(future.id), []);
  const stoppingSignal = await latePoll.promise;
  await app.close();
  assert(stoppingSignal.aborted);
  late.resolve([future]);
});

test("calendar schedules preserve local time across DST and skip weekends", () => {
  const spring = { startAtLocal: "2027-03-14T02:30", timeZone: "America/New_York", cadence: "daily" };
  const fall = { startAtLocal: "2026-11-01T01:30", timeZone: "America/New_York", cadence: "daily" };
  assert.equal(iso(nextScheduledAt(spring, ms("2027-03-14T06:59Z"))), "2027-03-14T07:00:00.000Z");
  assert.equal(iso(nextScheduledAt(spring, ms("2027-03-14T07:00Z"))), "2027-03-15T06:30:00.000Z");
  assert.equal(iso(nextScheduledAt(fall, ms("2026-11-01T05:00Z"))), "2026-11-01T05:30:00.000Z");
  assert.equal(iso(nextScheduledAt(fall, ms("2026-11-01T05:31Z"))), "2026-11-02T06:30:00.000Z");
  const weekdays = { startAtLocal: "2026-11-27T09:00", timeZone: "Asia/Shanghai", cadence: "weekdays" };
  const friday = ms("2026-11-27T01:00Z");
  assert.equal(iso(nextScheduledAt(weekdays, friday)), "2026-11-30T01:00:00.000Z");
  assert.equal(iso(nextScheduledAt({ ...weekdays, cadence: "weekly" }, friday)), "2026-12-04T01:00:00.000Z");
  assert.equal(nextScheduledAt({ ...weekdays, cadence: "once" }, friday), null);
  assert.equal(validWallClock("2026-02-30T09:00", "Asia/Shanghai"), false);
  assert.equal(validWallClock("2026-11-27T09:00", "UTC+8"), false);
});

test("automatic occurrences advance atomically across busy, missed and replayed ticks", () => {
  const store = new Store(":memory:");
  try {
    const bot = store.createBot("Scheduler", "Run this task");
    const spec = {
      botId: bot.id, name: "Daily task", instruction: "Daily request",
      startAtLocal: "2026-11-28T09:00", timeZone: "Asia/Shanghai", cadence: "daily",
    };
    const day1 = ms("2026-11-28T01:00Z");
    const day2 = ms("2026-11-29T01:00Z");
    const day3 = ms("2026-11-30T01:00Z");
    const schedule = store.schedules.create(spec, localAdmin, day1);
    const first = store.processScheduledRun(schedule.id, day1, day1 - 1000);
    assert.equal(first.status, "enqueued");
    assert.equal(store.processScheduledRun(schedule.id, day1, day1 - 1000), undefined);
    assert.equal(store.claim().id, first.runId);
    assert.equal(store.processScheduledRun(schedule.id, day2, day1 - 1000).status, "busy");
    assert.equal(store.processScheduledRun(schedule.id, day3 + 1, day3 + 1).status, "missed");
    assert.equal(iso(store.schedules.get(schedule.id).nextDue), "2026-12-01T01:00:00.000Z");
    assert.deepEqual(store.schedules.history(schedule.id).map(({ status }) => status), ["missed", "busy", "enqueued"]);
  } finally {
    store.close();
  }
});

test("a delayed tick records the earlier calendar occurrence when a time-zone jump compresses two days", () => {
  const store = new Store(":memory:");
  try {
    const bot = store.createBot("Scheduler", "Run this task");
    const spec = { botId: bot.id, name: "Daily task", instruction: "Daily request",
      startAtLocal: "2011-12-30T00:01", timeZone: "Pacific/Apia", cadence: "daily" };
    const startup = ms("2011-12-30T09:59Z");
    const firstDue = ms("2011-12-30T10:00Z");
    const latestDue = ms("2011-12-30T10:01Z");
    assert.equal(nextScheduledAt(spec, startup), firstDue);
    assert.equal(nextScheduledAt(spec, firstDue), latestDue);
    const rule = store.schedules.create(spec, localAdmin, firstDue);
    const accepted = store.processScheduledRun(rule.id, latestDue, startup);
    assert.deepEqual([accepted.status, accepted.scheduledAt], ["enqueued", iso(latestDue)]);
    assert.deepEqual(store.schedules.history(rule.id).map(({ status, scheduledAt, runId }) => [status, scheduledAt, runId]), [
      ["enqueued", iso(latestDue), accepted.runId], ["missed", iso(firstDue), null],
    ]);
    assert.equal(store.processScheduledRun(rule.id, latestDue, startup), undefined);
    assert.equal(iso(store.schedules.get(rule.id).nextDue), "2011-12-31T10:01:00.000Z");
    assert.equal(store.claim().id, accepted.runId);
    assert.equal(store.claim(), undefined);
  } finally {
    store.close();
  }
});

test("a restart records each recent offline miss and still accepts the occurrence due since startup", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-schedule-restart-"));
  const path = join(folder, "base.sqlite");
  t.after(() => rm(folder, { recursive: true, force: true }));
  const firstDue = ms("2026-11-28T01:00Z");
  const startup = ms("2026-11-30T01:00Z");
  const beforeRestart = new Store(path);
  let schedule;
  let oneOff;
  try {
    const bot = beforeRestart.createBot("Scheduler", "Run this task");
    schedule = beforeRestart.schedules.create({
      botId: bot.id, name: "Daily task", instruction: "Daily request",
      startAtLocal: "2026-11-28T09:00", timeZone: "Asia/Shanghai", cadence: "daily",
    }, localAdmin, firstDue);
    oneOff = beforeRestart.schedules.create({
      botId: bot.id, name: "One-time task", instruction: "One-time request",
      startAtLocal: "2026-11-28T09:00", timeZone: "Asia/Shanghai", cadence: "once",
    }, localAdmin, firstDue);
  } finally {
    beforeRestart.close();
  }

  const afterRestart = new Store(path);
  try {
    const now = startup + 1_000;
    const occurrence = afterRestart.processScheduledRun(schedule.id, now, startup);
    assert.deepEqual([occurrence.status, occurrence.scheduledAt], ["enqueued", iso(startup)]);
    assert.equal(afterRestart.processScheduledRun(schedule.id, now, startup), undefined);
    assert.deepEqual(afterRestart.schedules.history(schedule.id).map(({ status, scheduledAt, runId }) =>
      [status, scheduledAt, runId]), [
      ["enqueued", iso(startup), occurrence.runId],
      ["missed", "2026-11-29T01:00:00.000Z", null],
      ["missed", iso(firstDue), null],
    ]);
    assert.equal(iso(afterRestart.schedules.get(schedule.id).nextDue), "2026-12-01T01:00:00.000Z");
    const missedOnce = afterRestart.processScheduledRun(oneOff.id, now, startup);
    assert.deepEqual([missedOnce.status, missedOnce.scheduledAt, missedOnce.runId], ["missed", iso(firstDue), null]);
    assert.deepEqual(afterRestart.schedules.history(oneOff.id).map((entry) => ({ ...entry })), [missedOnce]);
    assert.equal(afterRestart.schedules.get(oneOff.id).nextDue, null);
    assert.equal(afterRestart.processScheduledRun(oneOff.id, now, startup), undefined);
    assert.equal(afterRestart.claim().id, occurrence.runId);
    assert.equal(afterRestart.claim(), undefined);
  } finally {
    afterRestart.close();
  }
});

test("resuming long pauses records only the recent calendar occurrences without enqueueing old runs", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-paused-calendar-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, "base.sqlite");
  const store = new Store(path);
  let weekdays;
  try {
    const bot = store.createBot("Scheduler", "Run this task");
    const common = { botId: bot.id, instruction: "Publish the report", timeZone: "America/New_York" };
    const start = ms("2025-01-01T14:00Z");
    const resumed = ms("2027-03-15T13:01Z");
    weekdays = store.schedules.create({ ...common, name: "Workdays", startAtLocal: "2025-01-01T09:00",
      cadence: "weekdays" }, localAdmin, start);
    store.setScheduleEnabled(weekdays.id, false, start - 1);
    assert.equal(store.processScheduledRun(weekdays.id, resumed, start - 1), undefined);
    const next = store.setScheduleEnabled(weekdays.id, true, resumed);
    assert.equal(next.nextRunAt, "2027-03-16T13:00:00.000Z");
    const history = store.schedules.history(weekdays.id);
    assert.equal(history.length, 100);
    assert(history.every(({ status, runId }) => status === "missed" && runId === null));
    assert.deepEqual(history.slice(0, 3).map(({ scheduledAt }) => scheduledAt), [
      "2027-03-15T13:00:00.000Z", "2027-03-12T14:00:00.000Z", "2027-03-11T14:00:00.000Z",
    ]);

    const earlier = ms("2026-10-25T05:30Z");
    const weekly = store.schedules.create({ ...common, name: "Weekly", startAtLocal: "2026-10-25T01:30",
      cadence: "weekly" }, localAdmin, earlier);
    store.setScheduleEnabled(weekly.id, false, earlier - 1);
    assert.equal(store.setScheduleEnabled(weekly.id, true, ms("2026-11-09T08:00Z")).nextRunAt, "2026-11-15T06:30:00.000Z");
    assert.deepEqual(store.schedules.history(weekly.id).map(({ scheduledAt }) => scheduledAt), [
      "2026-11-08T06:30:00.000Z", "2026-11-01T05:30:00.000Z", "2026-10-25T05:30:00.000Z",
    ]);
    assert.equal(store.claim(), undefined);
  } finally { store.close(); }

  const persisted = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(persisted.prepare("SELECT count(*) AS total FROM schedule_occurrences WHERE schedule_id = ?").get(weekdays.id).total, 100);
  } finally { persisted.close(); }
});

test("automation retry enters behind existing turns and blocks completed or uncertain writes", () => {
  const store = new Store(":memory:");
  try {
    const now = ms("2026-11-28T01:00Z");
    const bot = store.createBot("Scheduler", "Run this task");
    const conversation = store.createConversation(bot.id, localAdmin.userId);
    const schedule = store.schedules.create({
      botId: bot.id, conversationId: conversation.id, name: "Daily task", instruction: "Daily request",
      startAtLocal: "2026-11-28T09:01", timeZone: "Asia/Shanghai", cadence: "daily",
    }, localAdmin, now + 60_000);
    const failed = store.runScheduleNow(schedule.id, "first", now);
    const claim = store.claim();
    assert.equal(claim.id, failed.runId);
    store.finish(claim.id, "interrupted", null, "worker_disconnected");
    assert.equal(store.retryAutomation(claim.id, "too-early", localAdmin), "unavailable");
    store.releaseRunLease(claim);
    const queued = store.enqueue(bot.id, conversation.id, "Already queued", "queued-first").run;
    assert.equal(store.retryAutomation(claim.id, "ahead-of-current", localAdmin, 1), "unavailable");
    const retry = store.retryAutomation(claim.id, "retry", localAdmin, 0);
    assert.equal(retry.run.attempt, 1);
    const olderQueueEntry = store.claim();
    assert.equal(olderQueueEntry.id, queued.id);
    assert.equal(store.claim(), undefined);
    store.finish(queued.id, "succeeded", "Already done", null);
    store.releaseRunLease(olderQueueEntry);
    const retryClaim = store.claim();
    assert.deepEqual([retryClaim.id, retryClaim.attempt], [claim.id, 1]);
    store.finish(retryClaim.id, "failed", null, "execution_failed");
    store.releaseRunLease(retryClaim);
    const stale = store.retryAutomation(claim.id, "lost-receipt", localAdmin, 0);
    assert.deepEqual([stale.created, stale.run.state, stale.run.attempt], [false, "failed", 1]);
    assert.equal(store.claim(), undefined);
    const second = store.retryAutomation(claim.id, "observed-new-failure", localAdmin, 1);
    assert.deepEqual([second.created, second.run.attempt], [true, 2]);
    const secondClaim = store.claim();
    store.finish(secondClaim.id, "succeeded", "Retry succeeded", null);
    store.releaseRunLease(secondClaim);
    assert.equal(store.retryAutomation(claim.id, "retry", localAdmin).created, false);
    assert.equal(store.retryAutomation(claim.id, "after-success", localAdmin), "unavailable");

    for (const stage of ["completed-write", "unknown-write"]) {
      const occurrence = store.runScheduleNow(schedule.id, stage, now);
      const active = store.claim();
      assert.equal(active.id, occurrence.runId);
      const name = "fixture_write";
      store.startToolPause(active.id, stage, [{
        interruptId: stage, callId: stage, name, parameters: {},
        definition: { name, version: "1", description: "Test write", effect: "write", parameters: {} },
      }], Date.now() + 10_000);
      const [action] = store.tools.calls(store.tools.pause(active.id));
      store.resolveAction(store.actions.get(action.id), { decision: "approve" });
      assert.equal(store.tools.beginCall(action.id), true);
      if (stage === "completed-write") {
        store.finishTool(action.id, "complete", "Already written");
        store.finish(active.id, "failed", null, "execution_failed");
        store.releaseRunLease(active);
      } else {
        store.interruptStaleRuns();
        assert.equal(store.getRun(active.id).error, "tool_outcome_unknown");
      }
      assert.equal(store.retryAutomation(active.id, "must-not-repeat", localAdmin), "unavailable");
      assert.equal(store.visibleRunSummary(active.id, localAdmin).canRetryAutomation, undefined);
    }
    const takeover = store.runScheduleNow(schedule.id, "manual-takeover", now);
    const desktop = store.claim();
    assert.equal(desktop.id, takeover.runId);
    store.recordHumanDesktopInput(desktop.id);
    store.finish(desktop.id, "interrupted", null, "host_restarted");
    store.releaseRunLease(desktop);
    assert.equal(store.retryAutomation(desktop.id, "must-not-repeat-input", localAdmin), "unavailable");
    assert.equal(store.claim(), undefined);
    assert.equal(store.schedules.history(schedule.id).length, 4);
  } finally {
    store.close();
  }
});

test("a schedule creation receipt survives a restart and its original one-time deadline", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-schedule-creation-"));
  const path = join(directory, "base.sqlite");
  const token = "schedule-creation-owner-token";
  let now = ms("2026-11-28T12:00Z");
  let app;
  t.after(async () => { try { await app?.close(); } finally { await rm(directory, { recursive: true, force: true }); } });
  async function open() {
    const store = new Store(path);
    app = createApi({ store, token, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories(),
      clock: () => now, runtime: { execute: async () => assert.fail("No run is due") } });
    return new HyperbotClient(await app.listen({ host: "127.0.0.1", port: 0 }), token);
  }
  let client = await open();
  const bot = await client.createBot("Reporter", "Write a report");
  const spec = { name: "One report", botId: bot.id, instruction: "Generate summary",
    startAtLocal: "2026-11-28T12:01", timeZone: "UTC", cadence: "once" };
  const key = "initial-schedule";
  const [rule, duplicate] = await Promise.all([client.createSchedule(spec, key), client.createAutomation("schedule", spec, key)]);
  assert.deepEqual(duplicate, rule);
  assert.deepEqual(await client.listSchedules(), [rule]);
  await assert.rejects(client.createSchedule({ ...spec, name: "Another report" }, key), { status: 409, code: "idempotency_conflict" });
  await app.close();
  now = ms("2026-11-28T12:02Z");
  client = await open();
  assert.deepEqual(await client.createAutomation("schedule", spec, key), { ...rule, nextRunAt: null });
  assert.equal((await client.listSchedules()).length, 1);
  assert.deepEqual((await client.scheduleHistory(rule.id)).map(({ status }) => status), ["missed"]);
  await assert.rejects(client.createSchedule(spec, "new-key"), { status: 400, code: "schedule_must_be_in_future" });
});

test("SDK schedules a group run, pauses and resumes, and makes run-now idempotent", async (t) => {
  let now = ms("2026-11-28T12:00Z");
  const running = Promise.withResolvers();
  const release = Promise.withResolvers();
  const store = new Store(":memory:");
  const token = "local-schedules-test-token1";
  const app = createApi({
    store, token, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories(),
    clock: () => now, schedulePollMs: 15,
    runtime: { async execute({ runId, input }) {
      if (input === "Finish before closing") {
        running.resolve();
        await release.promise;
      }
      return { protocol: 1, runId, output: "ready" };
    } },
  });
  t.after(() => { release.resolve(); return app.close(); });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const client = new HyperbotClient(address, token);
  const bot = await client.createBot("Reporter", "Write a report");
  const group = await client.createGroup("Summaries");
  await client.addGroupMember(group.id, "bot", bot.id);
  const recurring = await client.createSchedule({
    name: "Reports", botId: bot.id, groupId: group.id, instruction: "Generate summary",
    startAtLocal: "2026-11-28T20:01", timeZone: "Asia/Shanghai", cadence: "daily",
  });
  assert.equal(recurring.nextRunAt, "2026-11-28T12:01:00.000Z");
  assert.equal((await client.setScheduleEnabled(recurring.id, false)).enabled, false);
  now = ms("2026-11-28T12:02Z");
  assert.equal((await client.setScheduleEnabled(recurring.id, true)).nextRunAt, "2026-11-29T12:01:00.000Z");
  assert.deepEqual((await client.scheduleHistory(recurring.id)).map(({ status }) => status), ["missed"]);
  assert.deepEqual((await client.listSchedules({ includeLatest: true }))[0].latestResult,
    { at: "2026-11-28T12:01:00.000Z", occurrenceStatus: "missed" });

  const manual = await client.runScheduleNow(recurring.id, "manual-run");
  assert.deepEqual(await client.runScheduleNow(recurring.id, "manual-run"), manual);
  assert.equal((await client.waitForRun(manual.runId, undefined, AbortSignal.timeout(5_000))).output, "ready");
  now = ms("2026-11-29T12:01Z");
  const timeout = AbortSignal.timeout(5_000);
  let automatic;
  while (!automatic) {
    automatic = (await client.scheduleHistory(recurring.id)).find(({ mode, status }) => mode === "automatic" && status === "enqueued");
    if (!automatic) await sleep(20, undefined, { signal: timeout });
  }
  assert.equal((await client.waitForRun(automatic.runId, undefined, timeout)).output, "ready");
  assert.deepEqual((await client.scheduleHistory(recurring.id)).map(({ runState }) => runState), ["succeeded", "succeeded", undefined]);
  const messages = await client.listGroupMessages(group.id);
  assert.deepEqual(messages.map(({ source, text }) => [source, text]), [
    ["schedule", "Schedule · Reports"], ["chat", "ready"],
    ["schedule", "Schedule · Reports"], ["chat", "ready"],
  ]);
  assert.equal((await client.listSchedules())[0].nextRunAt, "2026-11-30T12:01:00.000Z");

  await client.createRun(bot.id, "Finish before closing", "drain");
  await running.promise;
  const closing = app.close();
  try {
    const signal = AbortSignal.timeout(2_000);
    for (;;) {
      const check = await fetch(new URL("/v1/health", address), { signal, headers: { authorization: `Bearer ${token}` } });
      if ((await check.json()).error === "server_shutting_down") break;
      await sleep(10, undefined, { signal });
    }
    now = ms("2026-11-30T12:01Z");
    await sleep(60);
    assert.equal(store.schedules.history(recurring.id).length, 3);
    assert.equal(store.schedules.get(recurring.id).nextDue, now);
  } finally { release.resolve(); }
  await closing;
});

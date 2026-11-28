import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { createApi } from "../apps/server/dist/api.js";
import { localAdmin } from "../apps/server/dist/access.js";
import { nextScheduledAt, validWallClock } from "../apps/server/dist/schedules.js";
import { Store } from "../apps/server/dist/store.js";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";

const ms = (value) => Date.parse(value);
const iso = (value) => new Date(value).toISOString();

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

test("SDK schedules a group run, pauses and resumes, and makes run-now idempotent", async (t) => {
  let now = ms("2026-11-28T12:00Z");
  const store = new Store(":memory:");
  const token = "local-schedules-test-token1";
  const app = createApi({
    store, token, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories(),
    clock: () => now, schedulePollMs: 15,
    runtime: { execute: async ({ runId }) => ({ protocol: 1, runId, output: "ready" }) },
  });
  t.after(() => app.close());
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
});

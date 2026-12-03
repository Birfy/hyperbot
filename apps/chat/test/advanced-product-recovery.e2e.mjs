import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { KeywordMemories, RecentTurns } from "../../../packages/core/dist/index.js";
import { createApi } from "../../../packages/http/dist/api.js";
import { Store } from "../../../packages/persistence/dist/index.js";
import { FileArtifactStore } from "../../../packages/persistence/dist/artifacts.js";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { browserHarness, approvalForFile, completed, eventually } from "./advanced-product-fixture.mjs";
import { finish, pendingAction, token } from "./advanced-sdk-fixture.mjs";

const runFile = promisify(execFile);

test("HX-48 restoring a backup retries existing delivery and catches up a missed schedule once", { timeout: 55_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hyperbot-nightly-recovery-"));
  const source = join(root, "active", "state.sqlite");
  const target = join(root, "recovered", "state.sqlite");
  const bundle = join(root, "backup");
  let app;
  t.after(async () => {
    try { await app?.close(); } finally { await rm(root, { recursive: true, force: true }); }
  });
  await mkdir(dirname(source), { mode: 0o700 });
  const firstDay = "2026-11-30T09:00:00.000Z";
  const secondDay = "2026-12-01T09:00:00.000Z";
  const offlineDue = "2026-12-01T10:00:00.000Z";
  let now = Date.parse("2026-11-30T08:55Z");
  const executions = [];
  const resumption = [];
  const reports = new Map();
  const body = (report) => `# Stock exceptions · ${report}\nSKU 47 requires review.`;
  const name = (report) => `Stock exceptions ${report}.md`;
  const runtime = {
    async execute({ runId, triggerSource, input }) {
      assert.equal(triggerSource, "schedule");
      const report = input.startsWith("Catch up") ? "catch-up" : new Date(now).toISOString().slice(0, 10);
      reports.set(runId, report);
      executions.push(runId);
      return approvalForFile(runId, name(report), body(report));
    },
    async resume(runId, _continuation, [receipt]) {
      assert(receipt.ok);
      resumption.push(runId);
      return completed(runId, `Reviewed stock exceptions: ${reports.get(runId)}.`);
    },
  };
  const publication = [];
  const publisher = {
    id: "stock-exception-reports", version: "1",
    publish({ delivery, kind }, commit) {
      publication.push([delivery.runId, kind, delivery.attempts]);
      if (reports.get(delivery.runId) === "2026-12-01" && delivery.attempts === 0)
        throw new Error("Injected failure while the source is publishing");
      return commit();
    },
  };
  async function boot(db) {
    const store = new Store(db, undefined, publisher);
    app = createApi({ store, token, memories: store, runtime, logger: false, clock: () => now, schedulePollMs: 20,
      artifacts: new FileArtifactStore(join(dirname(db), "artifacts")), compressor: new RecentTurns(), retriever: new KeywordMemories() });
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    return { address, client: new HyperbotClient(address, token) };
  }
  async function backup(db, command) {
    const { stdout } = await runFile(process.execPath, ["apps/server/dist/backup-cli.js", command, bundle], {
      env: { ...process.env, HYPERBOT_DB: db, HYPERBOT_DESKTOP_IMAGE: "", HYPERBOT_PROFILE: "application" }, timeout: 8_000,
    });
    assert.deepEqual(JSON.parse(stdout), { command, artifacts: 2, desktopProfiles: null });
  }
  async function settle(client, runId) {
    const action = await pendingAction(client, runId);
    await client.resolveAction(action.id, { decision: "approve" });
    assert.equal((await finish(client, runId)).state, "succeeded");
    const files = await client.listArtifacts(runId);
    assert.equal(files.length, 1);
    const [artifact] = files;
    assert.equal(await (await client.downloadArtifact(artifact.id)).text(), body(reports.get(runId)));
    return artifact;
  }
  const original = await boot(source);
  const bot = await original.client.createBot("Stock reporter", "Report stock exceptions.", { enabledTools: ["save_text_artifact"] });
  const room = await original.client.createGroup("Stock reports");
  await original.client.addGroupMember(room.id, "bot", bot.id);
  const base = { botId: bot.id, groupId: room.id, timeZone: "UTC" };
  const weekdays = await original.client.createSchedule({ ...base, name: "Weekday stock exceptions", instruction: "Review stock exceptions",
    startAtLocal: firstDay.slice(0, 16), cadence: "weekdays" });
  async function runDay(date) {
    now = Date.parse(date);
    const { runId } = await eventually(async () => (await original.client.scheduleHistory(weekdays.id))
      .find((entry) => entry.scheduledAt === date && entry.runId));
    const artifact = await settle(original.client, runId);
    return { runId, artifact };
  }

  const sent = await runDay(firstDay);
  assert.equal((await original.client.publishArtifact(sent.artifact.id)).published, true);
  const sentReceipts = await original.client.listResultDeliveries(sent.runId);
  assert.deepEqual(sentReceipts.map(({ status }) => status), ["published", "published"]);
  const sentMessages = (await original.client.listGroupMessages(room.id)).filter(({ runId }) => runId === sent.runId);
  const pending = await runDay(secondDay);
  await assert.rejects(original.client.publishArtifact(pending.artifact.id), { status: 503, code: "result_delivery_pending" });
  const pendingReceipts = await original.client.listResultDeliveries(pending.runId);
  assert.deepEqual(pendingReceipts.map(({ status }) => status), ["pending", "pending"]);

  const missedRule = await original.client.createSchedule({ ...base, name: "One-time stock check", instruction: "Catch up the stock check",
    startAtLocal: offlineDue.slice(0, 16), cadence: "once" });
  await app.close();
  app = undefined;
  await assert.rejects(original.client.currentUser(), TypeError);
  await backup(source, "create");
  now = Date.parse("2026-12-01T10:30Z");
  await backup(target, "restore");
  const { address, client } = await boot(target);
  const missed = await eventually(async () => (await client.scheduleHistory(missedRule.id)).find(({ status }) => status === "missed"));
  assert.deepEqual([missed.mode, missed.scheduledAt, missed.runId], ["automatic", offlineDue, null]);
  assert.deepEqual(await client.listResultDeliveries(pending.runId), pendingReceipts);
  const { eventCursor } = await client.groupChat(room.id);

  const open = await browserHarness(t, address);
  const { page } = await open("HX-48", `/#group/${room.id}`);
  const task = page.locator(`[data-run-id="${pending.runId}"]`);
  for (const label of ["Retry delivery", `Retry delivery ${pending.artifact.name}`]) {
    const response = page.waitForResponse((response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname.startsWith(`/api/runs/${pending.runId}/deliveries/`));
    await task.getByRole("button", { name: label, exact: true }).click();
    assert.equal((await response).status(), 200);
  }
  const recovered = await client.listResultDeliveries(pending.runId);
  assert.deepEqual(recovered.map(({ id, status, attempts }) => [id, status, attempts]),
    pendingReceipts.map(({ id }) => [id, "published", 2]));
  const deliveryEvents = [];
  const publicEvents = [];
  for await (const event of client.groupEvents(room.id, eventCursor, AbortSignal.timeout(6_000), { includeDeliveries: true })) {
    if (event.type === "group.message.created") publicEvents.push(event.message.id);
    if (event.type === "group.run.delivery_changed" && event.runId === pending.runId) {
      deliveryEvents.push(event.delivery);
      if (deliveryEvents.length === recovered.length) break;
    }
  }
  assert.deepEqual(deliveryEvents, recovered.map(({ id, artifactId, status }) => ({ id, artifactId, status })));
  assert.deepEqual(publicEvents, recovered.map(({ messageId }) => messageId));
  assert.deepEqual((await client.listGroupMessages(room.id)).filter(({ runId }) => runId === sent.runId), sentMessages);
  assert.deepEqual(await client.listResultDeliveries(sent.runId), sentReceipts);
  assert.deepEqual(executions, [sent.runId, pending.runId]);
  assert.deepEqual(resumption, executions);

  await page.getByRole("button", { name: "Automations", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Automations" });
  const rule = panel.getByRole("listitem").filter({ hasText: missedRule.name });
  await rule.getByText(/Latest result · Missed/).waitFor();
  const receiptResponse = page.waitForResponse((response) =>
    response.request().method() === "POST" && new URL(response.url()).pathname === `/api/schedules/${missedRule.id}/run`);
  await rule.getByRole("button", { name: "Run now", exact: true }).click();
  const submitted = await receiptResponse;
  assert.equal(submitted.ok(), true);
  const { key } = submitted.request().postDataJSON();
  const catchUp = await submitted.json();
  assert.deepEqual(await client.runScheduleNow(missedRule.id, key), catchUp);
  const finalFile = await settle(client, catchUp.runId);
  assert.equal((await client.publishArtifact(finalFile.id)).published, true);
  assert.deepEqual((await client.scheduleHistory(missedRule.id)).map(({ mode, status, runId }) => [mode, status, runId]),
    [["manual", "enqueued", catchUp.runId], ["automatic", "missed", null]]);
  const messages = await client.listGroupMessages(room.id);
  const catchUpRun = await client.getRun(catchUp.runId);
  assert.deepEqual([catchUpRun.groupId, catchUpRun.triggerSource, catchUpRun.triggerName], [room.id, "schedule", missedRule.name]);
  const publishedCatchUp = messages.find(({ runId }) => runId === catchUp.runId);
  assert(messages.some(({ id, source: origin, text }) =>
    id === publishedCatchUp.replyTo.messageId && origin === "schedule" && text === `Schedule · ${missedRule.name}`));
  for (const { runId, artifact } of [sent, pending, { runId: catchUp.runId, artifact: finalFile }]) {
    assert.equal(messages.filter((message) => message.runId === runId && message.source === "chat").length, 1);
    assert.equal(messages.filter(({ artifacts }) => artifacts?.some(({ id }) => id === artifact.id)).length, 1);
    assert.equal(await (await client.downloadArtifact(artifact.id)).text(), body(reports.get(runId)));
  }
  assert.deepEqual(executions, [sent.runId, pending.runId, catchUp.runId]);
  assert.deepEqual(resumption, executions);
  assert.deepEqual(publication.filter(([id]) => id === sent.runId), [[sent.runId, "message", 0], [sent.runId, "artifact", 0]]);
  t.diagnostic(JSON.stringify({ retained: sent.runId, redelivered: pending.runId, missed: missed.id, caughtUp: catchUp.runId }));
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { createApi } from "../packages/http/dist/api.js";
import { Store } from "../packages/persistence/dist/store.js";
import { FileArtifactStore } from "../packages/persistence/dist/artifacts.js";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { revertApplicationCredentials } from "./support/legacy-db.mjs";

test("local publication rolls back partial effects and replays the saved result after replacing the publisher", {
  timeout: 20_000,
}, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-delivery-"));
  const path = join(folder, "base.sqlite");
  const adminToken = "result-delivery-test-admin-token";
  const input = "Generate a release report";
  const output = "The daily report was written.";
  const document = "# Today's report\n";
  const calls = [];
  let executes = 0;
  let resumes = 0;
  let active;
  t.after(async () => {
    try { await active?.close(); } finally { await rm(folder, { recursive: true, force: true }); }
  });
  async function boot(publisher) {
    await active?.close();
    const store = new Store(path, undefined, publisher);
    active = createApi({
      token: adminToken, store, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories(),
      artifacts: new FileArtifactStore(join(folder, "artifacts")),
      runtime: {
        async execute({ runId, tools }) {
          executes++;
          assert(tools.some(({ name }) => name === "save_text_artifact"));
          return { protocol: 1, runId, continuation: "fixture", tools: [{
            name: "save_text_artifact", callId: "save-report", interruptId: "approval-report",
            parameters: { name: "Daily report.md", text: document, format: "markdown" },
          }] };
        },
        async resume(runId, _continuation, replies) {
          resumes++;
          assert(replies[0].ok);
          return { protocol: 1, runId, output };
        },
      },
    });
    return active.listen({ host: "127.0.0.1", port: 0 });
  }
  let address = await boot({
    id: "test-publisher", version: "1",
    publish({ delivery, kind }, commit) {
      calls.push([delivery.id, kind, commit()]);
      throw new Error("Simulate a failure after the local write");
    },
  });
  const admin = new HyperbotClient(address, adminToken);
  const app = await admin.createApplication("Tasks", ["bots", "groups"]);
  const human = await admin.createUser("Owner");
  const guest = await admin.createUser("Viewer");
  const ownerKey = await admin.issueAppCredential(app.id, human.id);
  const guestKey = await admin.issueAppCredential(app.id, guest.id);
  let owner = new HyperbotClient(address, ownerKey);
  let observer = new HyperbotClient(address, guestKey);
  const bot = await owner.createBot("Writer", "Prepare a report");
  const group = await owner.createGroup("Reports");
  await owner.addGroupMember(group.id, "bot", bot.id);
  await owner.addGroupMember(group.id, "user", guest.id);
  await owner.setBotTool(bot.id, "save_text_artifact", true);
  const beforeRun = (await owner.groupChat(group.id)).eventCursor;

  const { runs: [run] } = await owner.postGroupMessage(group.id, { input, mentionedBotIds: [bot.id] }, randomUUID());
  let approval;
  const deadline = AbortSignal.timeout(4_000);
  while (!(approval = (await owner.listActions(run.id))[0])) await sleep(25, undefined, { signal: deadline });
  const [accepted, replayed] = await Promise.all([
    owner.resolveAction(approval.id, { decision: "approve" }), owner.resolveAction(approval.id, { decision: "approve" }),
  ]);
  assert.deepEqual(accepted, replayed);
  const final = await owner.waitForRun(run.id, undefined, AbortSignal.timeout(5_000));
  assert.equal(final.state, "succeeded");
  assert.equal(final.output, output);
  const [artifact] = await owner.listArtifacts(run.id);
  const contentPath = join(folder, "artifacts", artifact.id);
  const unavailablePath = contentPath + ".unavailable";
  await rename(contentPath, unavailablePath);
  try {
    await assert.rejects(owner.publishArtifact(artifact.id), { status: 503, code: "artifact_content_unavailable" });
    assert.deepEqual((await owner.listResultDeliveries(run.id)).map(({ artifactId }) => artifactId), [null]);
  } finally {
    await rename(unavailablePath, contentPath);
  }
  await assert.rejects(owner.publishArtifact(artifact.id), { status: 503, code: "result_delivery_pending" });
  const [reply, file] = await owner.listResultDeliveries(run.id);
  assert.deepEqual([reply.artifactId, file.artifactId], [null, artifact.id]);
  assert(calls.every(([, , messageId]) => typeof messageId === "string"));
  for (const receipt of [reply, file]) {
    assert.equal(receipt.status, "pending");
    assert.equal(receipt.messageId, null);
    assert.equal(receipt.attempts, 1);
    assert.deepEqual(receipt.publisher, { id: "test-publisher", version: "1" });
  }
  assert.deepEqual(calls.map(([id, kind]) => [id, kind]), [[reply.id, "message"], [file.id, "artifact"]]);
  assert.deepEqual((await observer.listGroupMessages(group.id)).map(({ text }) => text), [input]);
  assert.deepEqual(await observer.listGroupArtifacts(group.id), []);
  assert.deepEqual(await owner.listArtifacts(run.id), [artifact]);
  await assert.rejects(observer.downloadArtifact(artifact.id), { status: 404 });
  await assert.rejects(observer.listResultDeliveries(run.id), { status: 404 });
  await assert.rejects(observer.retryResultDelivery(run.id, reply.id), { status: 404 });

  const plainPage = await owner.groupChat(group.id);
  assert(!Object.hasOwn(plainPage, "pendingDeliveries"));
  const includePending = { includePendingDeliveries: true };
  assert.deepEqual((await owner.groupChat(group.id, undefined, includePending)).pendingDeliveries, [reply, file]);
  assert.deepEqual((await observer.groupChat(group.id, undefined, includePending)).pendingDeliveries, []);
  const beforeRestart = plainPage.eventCursor;
  address = await boot({
    id: "test-publisher", version: "2",
    publish({ delivery, kind }, commit) {
      const messageId = commit();
      calls.push([delivery.id, kind, messageId]);
      return messageId;
    },
  });
  owner = new HyperbotClient(address, ownerKey);
  observer = new HyperbotClient(address, guestKey);
  assert.deepEqual(await owner.listResultDeliveries(run.id), [reply, file]);
  await owner.removeGroupMember(group.id, "bot", bot.id);
  await assert.rejects(owner.retryResultDelivery(run.id, reply.id), { status: 409, code: "delivery_destination_unavailable" });
  assert.deepEqual(await owner.listResultDeliveries(run.id), [reply, file]);
  await owner.addGroupMember(group.id, "bot", bot.id);
  await writeFile(contentPath, Buffer.alloc(Buffer.byteLength(document), 0x58));
  try {
    await assert.rejects(owner.previewArtifact(artifact.id), { status: 404, code: "artifact_content_unavailable" });
    await assert.rejects(owner.downloadArtifact(artifact.id), { status: 404, code: "artifact_content_unavailable" });
    await assert.rejects(owner.retryResultDelivery(run.id, file.id), { status: 503, code: "artifact_content_unavailable" });
    assert.deepEqual(await owner.listResultDeliveries(run.id), [reply, file]);
    assert.deepEqual(await observer.listGroupArtifacts(group.id), []);
  } finally {
    await writeFile(contentPath, document);
  }
  const repeats = await Promise.all([
    owner.retryResultDelivery(run.id, reply.id), owner.retryResultDelivery(run.id, reply.id),
    owner.retryResultDelivery(run.id, file.id),
  ]);
  assert.deepEqual(repeats[0], repeats[1]);
  const published = await owner.publishArtifact(artifact.id);
  assert.equal(published.published, true);
  assert.deepEqual([repeats[0].status, repeats[2].status], ["published", "published"]);
  assert(calls.length === 4 && repeats.every((item) => item.attempts === 2 && item.publisher.version === "2"));
  const messages = await observer.listGroupMessages(group.id);
  const postedReply = messages.find(({ runId }) => runId === run.id);
  const postedFile = messages.find(({ source }) => source === "artifact");
  assert.equal(messages.length, 3);
  assert.deepEqual([postedReply.id, postedReply.text, postedReply.authorId], [repeats[0].messageId, output, bot.id]);
  assert.deepEqual([postedFile.id, postedFile.artifacts[0].id], [repeats[2].messageId, artifact.id]);
  assert.equal(await (await observer.downloadArtifact(artifact.id)).text(), document);
  assert.deepEqual((await owner.groupChat(group.id, undefined, includePending)).pendingDeliveries, []);
  assert.deepEqual(await owner.getRun(run.id), final);
  assert.deepEqual([executes, resumes], [1, 1]);
  const updates = await Array.fromAsync(owner.events(run.id));
  assert.deepEqual(updates.filter(({ type }) => type === "action.resolved").map(({ actionId }) => actionId), [approval.id]);
  assert.equal(updates.filter(({ type }) => type === "artifact.published").length, 1);
  assert(!updates.some(({ type }) => type === "run.delivery_changed"));
  const deliveryEvents = [];
  for await (const event of owner.events(run.id, 0, AbortSignal.timeout(4_000), { follow: true })) {
    if (event.type === "run.delivery_changed") deliveryEvents.push(event.delivery);
    if (deliveryEvents.length === 4) break;
  }
  for (const receipt of [reply, file]) {
    assert.deepEqual(deliveryEvents.filter(({ id }) => id === receipt.id).map(({ status }) => status), ["pending", "published"]);
  }
  const publicUpdates = await Array.fromAsync(observer.events(run.id));
  const publicFollow = observer.events(run.id, 0, AbortSignal.timeout(1_500), { follow: true });
  for (const event of publicUpdates) assert.deepEqual(await publicFollow.next(), { value: event, done: false });
  await assert.rejects(publicFollow.next(), { name: "TimeoutError" });

  const { message: checkpoint } = await owner.postGroupMessage(group.id, { input: "Delivery replay checkpoint" }, randomUUID());
  async function groupDeliveryEvents(client, cursor, options) {
    const delivered = [];
    for await (const event of client.groupEvents(group.id, cursor, AbortSignal.timeout(4_000), options)) {
      if (event.type === "group.run.delivery_changed") delivered.push(event);
      if (event.type === "group.message.created" && event.message.id === checkpoint.id) return delivered;
    }
    assert.fail("Group replay did not reach the checkpoint");
  }
  const options = { includeDeliveries: true };
  const ownerReplay = await groupDeliveryEvents(owner, beforeRun, options);
  assert.deepEqual(ownerReplay.map(({ runId, delivery: { id, artifactId, status } }) => [runId, id, artifactId, status]), [
    [run.id, reply.id, null, "pending"],
    [run.id, file.id, artifact.id, "pending"],
    [run.id, reply.id, null, "published"],
    [run.id, file.id, artifact.id, "published"],
  ]);
  assert.deepEqual(await groupDeliveryEvents(owner, beforeRestart, options), ownerReplay.slice(2));
  assert.deepEqual(await groupDeliveryEvents(owner, beforeRun), []);
  assert.deepEqual(await groupDeliveryEvents(observer, beforeRun, options), []);

  await active.close();
  active = undefined;
  const legacy = new DatabaseSync(path);
  try {
    const attempts = legacy.prepare("SELECT publisher_version, status FROM group_result_attempts WHERE delivery_id = ? ORDER BY attempt").all(reply.id);
    assert.deepEqual(attempts.map(({ publisher_version, status }) => [publisher_version, status]), [["1", "failed"], ["2", "published"]]);
    // Retain only the schema and publication events that existed in database v18.
    revertApplicationCredentials(legacy);
    legacy.exec(`
      DELETE FROM events WHERE kind = 'run.delivery_changed';
      DELETE FROM group_events WHERE json_extract(data, '$.type') = 'group.run.delivery_changed';
      DROP TABLE bot_profile_revisions;
      ALTER TABLE bots DROP COLUMN profile_version;
      ALTER TABLE bots DROP COLUMN avatar;
      ALTER TABLE runs DROP COLUMN bot_profile_version;
      DROP TABLE group_result_attempts;
      DROP TABLE group_result_deliveries;
      ALTER TABLE schedules DROP COLUMN conversation_id;
      ALTER TABLE webhooks DROP COLUMN conversation_id;
      ALTER TABLE connector_triggers DROP COLUMN conversation_id;
      ALTER TABLE runs DROP COLUMN trigger_source;
      ALTER TABLE runs DROP COLUMN trigger_name;
      PRAGMA user_version = 18;
    `);
  } finally { legacy.close(); }
  address = await boot(undefined);
  owner = new HyperbotClient(address, ownerKey);
  const migrated = await owner.listResultDeliveries(run.id);
  assert.deepEqual(migrated.map(({ artifactId, messageId, status }) => [artifactId, messageId, status]),
    [[null, postedReply.id, "published"], [artifact.id, postedFile.id, "published"]]);
  assert.deepEqual(await owner.retryResultDelivery(run.id, migrated[0].id), migrated[0]);
  const recoveredMessages = await owner.listGroupMessages(group.id);
  assert.equal(recoveredMessages.length, 4);
  assert.equal(recoveredMessages.at(-1).id, checkpoint.id);
});

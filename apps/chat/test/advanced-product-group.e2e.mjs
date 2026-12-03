import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { groupServices } from "../../../packages/core/dist/index.js";
import { defaultGroupRouterPlugin } from "../../../packages/persistence/dist/index.js";
import { activatePlugins } from "../../../packages/runtime/dist/index.js";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { finish, fixture, pendingAction } from "./advanced-sdk-fixture.mjs";
import { approvalCard, approvalForFile, browserHarness, completed, eventually, send } from "./advanced-product-fixture.mjs";

test("HX-41 parallel Bot replies and quote routing respect current membership and private sources", { timeout: 38_000 }, async (t) => {
  const allowReviewer = Promise.withResolvers();
  t.after(() => allowReviewer.resolve());
  const requests = [];
  let analyst, reviewer;
  const host = await activatePlugins([defaultGroupRouterPlugin], [groupServices.router], "required");
  t.after(() => host.close());
  const { address, client } = await fixture(t, {
    async execute(request) {
      requests.push(request);
      if (request.input === "Audit the estimate together" && request.bot.id === reviewer.id) {
        await allowReviewer.promise;
      }
      const output = request.bot.id === analyst.id ? "Analyst estimate submitted." : "Reviewer check submitted.";
      return completed(request.runId, output);
    },
  }, { policies: { messageRouter: host.require(groupServices.router) } });

  const group = await client.createGroup("Revenue review");
  analyst = await client.createBot("Analyst", "Keep analyst notes scoped.");
  reviewer = await client.createBot("Reviewer", "Keep reviewer notes scoped.");
  for (const [bot, label] of [[analyst, "analyst"], [reviewer, "reviewer"]]) {
    await client.addGroupMember(group.id, "bot", bot.id);
    await client.addMemory(bot.id, `Approved ${label} assumptions`, { visibility: "shared", pinned: true });
    await client.addMemory(bot.id, `Private ${label} figures`, { visibility: "private", pinned: true });
  }
  const estimate = await client.uploadArtifact("estimate.csv", new Blob(["region,amount\nA,49\nB,36\n"]), randomUUID(), group.id);
  const first = await client.postGroupMessage(group.id, { input: "Audit the estimate together", mentionedBotIds: [analyst.id, reviewer.id],
    artifactIds: [estimate.id] }, randomUUID());
  assert.deepEqual(first.runs.map(({ botId }) => botId).sort(), [analyst.id, reviewer.id].sort());
  assert.equal(new Set(first.runs.map(({ id }) => id)).size, 2);
  const [analystRun, reviewerRun] = [analyst, reviewer].map((bot) => first.runs.find(({ botId }) => botId === bot.id));
  try {
    await eventually(() => requests.find(({ runId }) => runId === reviewerRun.id));
    assert.equal((await finish(client, analystRun.id)).state, "succeeded");
    assert.equal((await client.getRun(reviewerRun.id)).state, "running");
  } finally { allowReviewer.resolve(); }
  assert.equal((await finish(client, reviewerRun.id)).state, "succeeded");
  for (const [run, label] of [[analystRun, "analyst"], [reviewerRun, "reviewer"]]) {
    const executed = requests.find(({ runId }) => runId === run.id);
    assert.deepEqual(executed.memories, [`Approved ${label} assumptions`]);
    assert.deepEqual(executed.inputArtifacts.map(({ id }) => id), [estimate.id]);
  }
  const prior = (await client.listGroupMessages(group.id)).find(({ runId }) => runId === analystRun.id);
  assert.equal(prior.authorId, analyst.id);
  const open = await browserHarness(t, address);
  const { page } = await open("HX-41", `/#group/${group.id}`);
  const quote = () => page.locator(`[data-message-id="${prior.id}"]`).getByRole("button", { name: "Quote message" });
  await quote().click();
  await send(page, "What supported the estimate?");
  const baseline = await eventually(async () => (await client.listGroupMessages(group.id)).find(({ text }) => text === "What supported the estimate?"));
  assert.deepEqual(baseline.mentionedBotIds, []);
  assert.equal(baseline.replyTo.messageId, prior.id);
  assert.deepEqual(baseline.routing, { kind: "respond", botIds: [analyst.id] });
  const replyToBaseline = await eventually(async () => (await client.listGroupMessages(group.id))
    .find(({ text, authorId, id }) => text === prior.text && authorId === analyst.id && id !== prior.id));
  assert.equal((await client.getRun(replyToBaseline.runId)).botId, analyst.id);

  const getRecent = await client.postGroupMessage(group.id, { input: "Reviewer, record the latest assumptions", mentionedBotIds: [reviewer.id] }, randomUUID());
  assert.equal((await finish(client, getRecent.runs[0].id)).state, "succeeded");
  const duplicateName = await client.createBot("Analyst", "A different Bot with the same name.");
  await client.addMemory(duplicateName.id, "Replacement-only marker", { pinned: true, visibility: "shared" });
  await client.removeGroupMember(group.id, "bot", analyst.id);
  await client.addGroupMember(group.id, "bot", duplicateName.id);
  await quote().click();
  await send(page, "Can the current team verify the old estimate?");
  const changed = await eventually(async () => (await client.listGroupMessages(group.id))
    .find(({ text }) => text === "Can the current team verify the old estimate?"));
  assert.equal(changed.replyTo.messageId, prior.id);
  assert.deepEqual(changed.routing, { kind: "respond", botIds: [reviewer.id] });
  const current = await eventually(() => requests.find(({ input }) => input === changed.text));
  assert.equal(current.bot.id, reviewer.id);
  assert.equal(current.quotedMessage.messageId, prior.id);
  assert.deepEqual(current.memories, ["Approved reviewer assumptions"]);
  assert.equal((await finish(client, current.runId)).state, "succeeded");
  t.diagnostic(JSON.stringify({ quote: prior.id, original: analyst.id, current: reviewer.id, replacement: duplicateName.id }));
});

test("HX-42 wide and narrow Chat restore a preview, approval and file across disconnects", { timeout: 48_000 }, async (t) => {
  const canApprove = Promise.withResolvers();
  const canFinish = Promise.withResolvers();
  const beginResume = Promise.withResolvers();
  t.after(() => { canApprove.resolve(); canFinish.resolve(); });
  const filename = "Handover pack.md";
  const preview = "Checking the handover sources…";
  const output = "Handover pack delivered.";
  const { address, client } = await fixture(t, {
    async execute({ runId }, target) {
      target.onOutput(preview);
      await canApprove.promise;
      return approvalForFile(runId, filename, "# Handover\nSource: inventory report.");
    },
    async resume(runId, _continuation, [receipt]) {
      assert(receipt.ok);
      beginResume.resolve();
      await canFinish.promise;
      return completed(runId, output);
    },
  });
  const bot = await client.createBot("Handover", "Prepare the handover.", { enabledTools: ["save_text_artifact"] });
  const conversation = await client.createConversation(bot.id);
  const path = `/#bot/${bot.id}/${conversation.id}`;
  const open = await browserHarness(t, address);
  const { page: desktop } = await open("HX-42-desktop", path);
  const { page: phone, context: mobile } = await open("HX-42-phone", path, { viewport: { width: 390, height: 844 } });
  await send(desktop, "Prepare the project handover");
  await Promise.all([desktop, phone].map((page) => page.getByText(preview, { exact: true }).waitFor()));
  const [run] = await client.listRuns(conversation.id);
  async function reconnect() {
    const request = phone.waitForRequest((request) => new URL(request.url()).pathname === `/api/conversations/${conversation.id}/events`);
    await mobile.setOffline(false);
    const cursor = new URL((await request).url()).searchParams.get("cursor");
    assert(Number(cursor) > 0, "A reconnect must supply the last delivered event cursor");
  }
  await mobile.setOffline(true);
  await phone.getByText(preview, { exact: true }).waitFor();
  canApprove.resolve();
  await approvalCard(desktop).waitFor();
  const pending = await pendingAction(client, run.id);
  await reconnect();
  await approvalCard(phone).waitFor();

  await mobile.setOffline(true);
  await approvalCard(desktop).getByRole("button", { name: "Allow once" }).click();
  await beginResume.promise;
  await reconnect();
  await approvalCard(phone).waitFor({ state: "hidden" });
  await mobile.setOffline(true);
  canFinish.resolve();
  assert.equal((await finish(client, run.id)).state, "succeeded");
  const events = await Array.fromAsync(client.events(run.id));
  const settled = events.find(({ type, state }) => type === "run.state_changed" && state === "succeeded");
  const frame = `id: ${settled.id}\ndata: ${JSON.stringify(settled)}\n\n`;
  await phone.route(`**/api/conversations/${conversation.id}/events?*`, (route) =>
    route.fulfill({ contentType: "text/event-stream; charset=utf-8", body: frame + frame }), { times: 1 });
  await reconnect();
  for (const page of [desktop, phone]) {
    const reply = page.getByText(output, { exact: true });
    await reply.waitFor();
    assert.equal(await reply.count(), 1);
    assert.equal(await approvalCard(page).count(), 0);
    const file = page.getByRole("button", { name: `Preview ${filename}` });
    assert.equal(await file.count(), 1);
  }
  await phone.getByRole("button", { name: `Preview ${filename}` }).click();
  await phone.getByRole("dialog", { name: filename }).getByText("Source: inventory report.", { exact: false }).waitFor();
  const [viewWidth, documentWidth] = await phone.evaluate(() => [document.documentElement.clientWidth, document.documentElement.scrollWidth]);
  assert.equal(viewWidth, documentWidth);
  assert.deepEqual(events.filter(({ type }) => type === "action.resolved").map(({ actionId }) => actionId), [pending.id]);
  assert.equal((await client.listArtifacts(run.id)).length, 1);
  t.diagnostic(JSON.stringify({ runId: run.id, actionId: pending.id, replayedEvent: settled.id }));
});

test("HX-44 Chat retries only failed group publication and delivers one reply and attachment", { timeout: 58_000 }, async (t) => {
  const calls = new Map();
  const execution = new Map();
  const attempts = [];
  const file = (variant) => `Supplier review ${variant}.md`;
  const conclusion = (variant) => `Supplier switch reviewed for ${variant}.`;
  const { address, client } = await fixture(t, {
    async execute({ runId, input }) {
      calls.set(runId, (calls.get(runId) ?? 0) + 1);
      const variant = input.split(" ").at(-1);
      execution.set(runId, variant);
      return approvalForFile(runId, file(variant), "# Supplier switch\nVendor A closes Friday.");
    },
    async resume(runId, _continuation, [receipt]) {
      assert(receipt.ok);
      calls.set(runId, calls.get(runId) + 1);
      return completed(runId, conclusion(execution.get(runId)));
    },
  }, { publisher: {
    id: "supplier-announcement", version: "1",
    publish({ delivery, kind }, commit) {
      const mode = execution.get(delivery.runId);
      attempts.push([delivery.runId, kind, delivery.attempts]);
      if (delivery.attempts === 0) {
        if (mode === "after-write") commit();
        throw new Error("Injected local publication failure");
      }
      return commit();
    },
  } });
  const group = await client.createGroup("Supplier announcements");
  const bot = await client.createBot("Supplier reviewer", "Summarize approved announcements.", { enabledTools: ["save_text_artifact"] });
  await client.addGroupMember(group.id, "bot", bot.id);
  const writer = await client.createUser("Announcement operator");
  const application = await client.createApplication("Announcement workspace", ["bots", "groups"]);
  const credential = await client.issueAppCredential(application.id, writer.id);
  await client.addGroupMember(group.id, "user", writer.id);
  const member = new HyperbotClient(address, credential);
  const open = await browserHarness(t, address, credential);
  const path = `/#group/${group.id}`;
  const pages = [(await open("HX-44-operator", path)).page, (await open("HX-44-second-tab", path)).page];

  async function prepare(variant) {
    const { runs: [run] } = await member.postGroupMessage(group.id, { input: `Review supplier switch ${variant}`,
      mentionedBotIds: [bot.id] }, randomUUID());
    await pendingAction(member, run.id);
    const card = (page) => page.locator(`[data-run-id="${run.id}"]`);
    await approvalCard(card(pages[0])).getByRole("button", { name: "Allow once" }).click();
    assert.equal((await finish(member, run.id)).output, conclusion(variant));
    const [artifact] = await member.listArtifacts(run.id);
    await card(pages[0]).getByRole("button", { name: "Share with the group" }).click();
    const [reply, attachment] = await eventually(async () => {
      const records = await member.listResultDeliveries(run.id);
      return records.length === 2 ? records : undefined;
    });
    assert.deepEqual([reply.artifactId, attachment.artifactId], [null, artifact.id]);
    assert.deepEqual([reply.status, attachment.status], ["pending", "pending"]);
    assert.equal((await client.listGroupMessages(group.id)).filter(({ runId }) => runId === run.id).length, 0);
    return { run, artifact, reply, attachment, card };
  }

  async function replayClicks({ run, card }, delivery, label) {
    const path = `/api/runs/${run.id}/deliveries/${delivery.id}/retry`;
    const unblock = Promise.withResolvers();
    const seen = pages.map(() => Promise.withResolvers());
    try {
      for (const [index, page] of pages.entries()) {
        await page.route(`**${path}`, async (route) => {
          seen[index].resolve();
          await unblock.promise;
          await route.continue();
        }, { times: 1 });
      }
      const replies = pages.map((page) => page.waitForResponse((response) =>
        response.request().method() === "POST" && new URL(response.url()).pathname === path));
      await Promise.all(pages.map((page) => card(page).getByRole("button", { name: label, exact: true }).click()));
      await Promise.all(seen.map(({ promise }) => promise));
      unblock.resolve();
      const responses = await Promise.all(replies);
      assert.deepEqual(responses.map((response) => response.status()), [200, 200]);
      const [published, replay] = await Promise.all(responses.map((response) => response.json()));
      assert.deepEqual(published, replay);
      assert.deepEqual([published.status, published.attempts], ["published", 2]);
      return published;
    } finally { unblock.resolve(); }
  }

  for (const variant of ["before-write", "after-write"]) {
    const state = await prepare(variant);
    const { run, artifact, reply, attachment } = state;
    const savedMessage = await replayClicks(state, reply, "Retry delivery");
    const savedFile = await replayClicks(state, attachment, `Retry delivery ${file(variant)}`);
    assert.equal(calls.get(run.id), 2);
    assert.deepEqual(await member.listResultDeliveries(run.id), [savedMessage, savedFile]);
    const messages = await client.listGroupMessages(group.id);
    assert.equal(messages.filter(({ runId, text }) => runId === run.id && text === conclusion(variant)).length, 1);
    assert.equal(messages.filter(({ artifacts }) => artifacts?.some(({ id }) => id === artifact.id)).length, 1);
    assert.deepEqual(attempts.filter(([id]) => id === run.id).map(([, kind, attempt]) => [kind, attempt]),
      [["message", 0], ["artifact", 0], ["message", 1], ["artifact", 1]]);
    assert.equal((await member.listArtifacts(run.id))[0].id, artifact.id);
    assert.equal((await Array.fromAsync(member.events(run.id))).filter(({ type }) => type === "action.resolved").length, 1);
  }

  const revoked = await prepare("removed");
  const beforeRemoval = attempts.length;
  await client.removeGroupMember(group.id, "user", writer.id);
  for (const receipt of [revoked.reply, revoked.attachment]) {
    await assert.rejects(member.retryResultDelivery(revoked.run.id, receipt.id), { status: 404 });
  }
  assert.equal(attempts.length, beforeRemoval);
  assert.equal((await client.listGroupMessages(group.id)).filter(({ runId }) => runId === revoked.run.id).length, 0);
  assert.equal((await client.listGroupArtifacts(group.id)).some(({ id }) => id === revoked.artifact.id), false);
  t.diagnostic(JSON.stringify({ publicationAttempts: attempts.length, cancelledPublication: revoked.run.id }));
});

test("HX-43 Chat and a workbench share a Bot while keeping users, groups and same-name files scoped", { timeout: 36_000 }, async (t) => {
  const requestFiles = new Map();
  const resumed = [];
  const { address, client: admin } = await fixture(t, {
    async execute({ runId, input, inputArtifacts }) {
      requestFiles.set(runId, inputArtifacts.map(({ id }) => id));
      if (input === "Check the workbench draft") {
        return { protocol: 1, runId, continuation: "workbench-review", tools: [{
          name: "ask_user", callId: "verify", interruptId: "confirm", parameters: { question: "Include the workbench notes?" },
        }] };
      }
      return approvalForFile(runId, "Project digest.md", "# Project digest\nPublic milestones only.");
    },
    async resume(runId, _continuation, [receipt]) {
      assert(receipt.ok);
      resumed.push(runId);
      return completed(runId, "Project digest prepared.");
    },
  });
  const chatApp = await admin.createApplication("Chat app", ["bots", "groups"]);
  const workbenchApp = await admin.createApplication("Project workbench", ["bots", "groups"]);
  const alice = await admin.createUser("Project lead");
  const bob = await admin.createUser("Workbench reviewer");
  const aliceKey = await admin.issueAppCredential(chatApp.id, alice.id);
  const bobKey = await admin.createAppCredential(workbenchApp.id, bob.id);
  const chat = new HyperbotClient(address, aliceKey);
  const workbench = new HyperbotClient(address, bobKey.token);
  const bot = await chat.createBot("Shared digest", "Review documents that this application can read.",
    { enabledTools: ["ask_user", "save_text_artifact"] });
  await chat.shareBot(bot.id, workbenchApp.id, bob.id);
  assert.equal((await workbench.getBot(bot.id)).id, bot.id);
  const room = await chat.createGroup("Project group");
  const otherRoom = await workbench.createGroup("Workbench group");
  await chat.addGroupMember(room.id, "bot", bot.id);
  const publicDraft = "Milestone handoff is Monday.";
  const workbenchDraft = "Private estimates are provisional.";
  const chatFile = await chat.uploadArtifact("draft.md", new Blob([publicDraft]), "shared-draft-name", room.id);
  const workbenchFile = await workbench.uploadArtifact("draft.md", new Blob([workbenchDraft]), "shared-draft-name");
  assert.notEqual(chatFile.id, workbenchFile.id);
  assert.equal(await (await chat.downloadArtifact(chatFile.id)).text(), publicDraft);
  assert.equal(await (await workbench.downloadArtifact(workbenchFile.id)).text(), workbenchDraft);
  await assert.rejects(chat.listGroupMessages(otherRoom.id), { status: 404 });
  await assert.rejects(workbench.listGroupMessages(room.id), { status: 404 });
  await assert.rejects(chat.downloadArtifact(workbenchFile.id), { status: 404 });
  await assert.rejects(workbench.downloadArtifact(chatFile.id), { status: 404 });

  const chatTask = await chat.postGroupMessage(room.id, { input: "Publish the project milestones",
    mentionedBotIds: [bot.id], artifactIds: [chatFile.id] }, randomUUID());
  const privateThread = await workbench.createConversation(bot.id);
  await assert.rejects(workbench.postMessage(privateThread.id, {
    input: "Check another group's draft", artifactIds: [chatFile.id],
  }, randomUUID()), { status: 404, code: "artifact_not_found" });
  const privateTask = await workbench.postMessage(privateThread.id, {
    input: "Check the workbench draft", artifactIds: [workbenchFile.id],
  }, randomUUID());
  const [chatRun] = chatTask.runs;
  const [privateRun] = privateTask.runs;
  const [chatAction, privateAction] = await Promise.all([pendingAction(chat, chatRun.id), pendingAction(workbench, privateRun.id)]);
  assert.deepEqual(requestFiles.get(chatRun.id), [chatFile.id]);
  assert.deepEqual(requestFiles.get(privateRun.id), [workbenchFile.id]);
  await assert.rejects(workbench.resolveAction(chatAction.id, { decision: "approve" }), { status: 404 });
  await assert.rejects(chat.resolveAction(privateAction.id, { decision: "answer", text: "Include them" }), { status: 404 });
  await admin.revokeAppCredential(workbenchApp.id, bobKey.credential.id);
  await assert.rejects(workbench.resolveAction(privateAction.id, { decision: "answer", text: "Include them" }), { status: 401 });
  await assert.rejects(workbench.downloadArtifact(workbenchFile.id), { status: 401 });

  const open = await browserHarness(t, address, aliceKey);
  const { page } = await open("HX-43", `/#group/${room.id}`);
  const task = page.locator(`[data-run-id="${chatRun.id}"]`);
  await approvalCard(task).getByRole("button", { name: "Allow once" }).click();
  assert.equal((await finish(chat, chatRun.id)).state, "succeeded");
  await task.getByRole("button", { name: "Share with the group" }).click();
  const publicFile = page.getByRole("button", { name: "Preview Project digest.md" }).last();
  await publicFile.click();
  const preview = page.getByRole("dialog", { name: "Project digest.md" });
  await preview.getByText("Public milestones only.", { exact: false }).waitFor();
  assert.equal(await preview.getByText(workbenchDraft, { exact: false }).count(), 0);
  const [delivered] = await chat.listArtifacts(chatRun.id);
  assert.deepEqual((await chat.listGroupArtifacts(room.id)).map(({ id }) => id).sort(), [chatFile.id, delivered.id].sort());
  const replacement = new HyperbotClient(address, await admin.issueAppCredential(workbenchApp.id, bob.id));
  assert.equal((await replacement.getBot(bot.id)).id, bot.id);
  assert.deepEqual(await replacement.listGroupArtifacts(otherRoom.id), []);
  await assert.rejects(replacement.downloadArtifact(delivered.id), { status: 404 });
  assert.deepEqual(resumed, [chatRun.id]);
  t.diagnostic(JSON.stringify({ chatRun: chatRun.id, privateRun: privateRun.id, publishedArtifact: delivered.id }));
});

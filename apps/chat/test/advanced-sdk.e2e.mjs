import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { chromium } from "playwright";
import { KeywordMemories, RecentTurns } from "../../../packages/core/dist/index.js";
import { createApi } from "../../../packages/http/dist/api.js";
import { Store } from "../../../packages/persistence/dist/index.js";
import { FileArtifactStore } from "../../../packages/persistence/dist/artifacts.js";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { pdfWithText } from "../../../tests/support/attachment-reader.mjs";
import { recordedContext } from "../../../tests/support/browser-recording.mjs";
import { createChatApp } from "../dist/server.js";

const token = "nightly-e2e-api-fixture";
const approved = { decision: "approve" };
const denied = { decision: "deny" };
const report = { name: "handover.md", format: "markdown", text: "# Handover\nVerified." };
const result = (runId, output) => ({ protocol: 1, runId, output });
const review = (runId) => ({
  protocol: 1, runId, continuation: "handover-fixture",
  tools: [{ name: "save_text_artifact", parameters: report, callId: "file", interruptId: "approval" }],
});

async function fixture(t, runtime) {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-nightly-e2e-"));
  let app;
  t.after(async () => {
    try { await app?.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  async function boot() {
    await app?.close();
    const store = new Store(join(directory, "state.sqlite"));
    app = createApi({ store, runtime, token, memories: store, logger: false,
      artifacts: new FileArtifactStore(join(directory, "files")), compressor: new RecentTurns(), retriever: new KeywordMemories() });
    return app.listen({ host: "127.0.0.1", port: 0 });
  }
  const address = await boot();
  return { address, boot, client: new HyperbotClient(address, token) };
}

async function faultProxy(t, address, faults) {
  const server = createServer((incoming, outgoing) => {
    const target = new URL(incoming.url, address);
    const fault = faults.get(incoming.method + " " + target.pathname)?.shift();
    const upstream = request(target, { method: incoming.method, headers: { ...incoming.headers, host: target.host } }, async (response) => {
      try {
        if (!fault) {
          outgoing.writeHead(response.statusCode, response.headers);
          response.pipe(outgoing);
        } else if (fault === "drop-receipt") {
          assert(response.statusCode >= 200 && response.statusCode < 300);
          for await (const _chunk of response) { /* Wait for the committed response. */ }
          outgoing.destroy();
        } else {
          assert.equal(response.statusCode, 200);
          outgoing.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
          const marker = Buffer.from(fault.marker);
          let prefix = Buffer.alloc(0);
          for await (const chunk of response) {
            prefix = Buffer.concat([prefix, chunk]);
            const index = prefix.indexOf(marker);
            if (index >= 0) {
              outgoing.end(prefix.subarray(0, index + fault.bytes));
              return;
            }
            assert(prefix.length < 65536, "Expected the cut marker near the beginning of the feed");
          }
          assert.fail("The feed closed before the cut marker");
        }
      } catch (error) {
        outgoing.destroy(error);
      }
    });
    outgoing.on("close", () => upstream.destroy());
    upstream.on("error", (error) => outgoing.destroy(error));
    incoming.pipe(upstream);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return new HyperbotClient(`http://127.0.0.1:${server.address().port}`, token);
}

const finish = (client, id) => client.waitForRun(id, undefined, AbortSignal.timeout(8_000));

async function pendingAction(client, id) {
  const signal = AbortSignal.timeout(6_000);
  for (;;) {
    signal.throwIfAborted();
    const [action] = await client.listActions(id);
    if (action) return action;
    await sleep(25, undefined, { signal });
  }
}

async function through(stream, stop) {
  const seen = [];
  for await (const event of stream) {
    seen.push(event);
    if (stop(event)) return seen;
  }
  assert.fail("The event feed ended before its checkpoint");
}

function deduplicate(events) {
  return [...new Map(events.map((event) => [event.id, event])).values()];
}

test("HX-49 lost SDK response keeps one handover run and artifact across restart", { timeout: 25_000 }, async (t) => {
  const executed = [];
  const { address, boot, client } = await fixture(t, {
    async execute({ runId }) { executed.push(runId); return review(runId); },
    async resume(runId) { return result(runId, "Handover settled."); },
  });
  const bot = await client.createBot("Handover", "Prepare a report.", { enabledTools: ["save_text_artifact"] });
  const conversation = await client.createConversation(bot.id);
  const inputFile = await client.uploadArtifact("handover.txt", new Blob(["Handover notes"]), randomUUID());
  const message = { input: "Generate the handover report", artifactIds: [inputFile.id] };
  const key = randomUUID();
  const proxy = await faultProxy(t, address, new Map([
    [`POST /v1/conversations/${conversation.id}/messages`, ["drop-receipt"]],
  ]));
  await assert.rejects(proxy.postMessage(conversation.id, message, key), TypeError);
  const [accepted] = await client.listRuns(conversation.id);
  assert(accepted, "The server committed the run before the response was lost");
  const [submitted] = await client.conversationMessages(conversation.id);
  await client.resolveAction((await pendingAction(client, accepted.id)).id, approved);
  assert.equal((await finish(client, accepted.id)).state, "succeeded");

  const reopened = await boot();
  const restarted = new HyperbotClient(reopened, token);
  const worker = new HyperbotClient(reopened, token);
  const [replay, repeat] = await Promise.all([
    restarted.postMessage(conversation.id, message, key),
    worker.postMessage(conversation.id, message, key),
    assert.rejects(worker.postMessage(conversation.id, { ...message, input: "Replace the handover" }, key), { status: 409 }),
  ]);
  assert.deepEqual([replay.message.id, repeat.message.id], [submitted.id, submitted.id]);
  assert.deepEqual(replay.message.artifacts.map(({ id }) => id), [inputFile.id]);
  assert.deepEqual([replay.runs[0].id, repeat.runs[0].id], [accepted.id, accepted.id]);
  assert.deepEqual((await restarted.listRuns(conversation.id)).map(({ id }) => id), [accepted.id]);
  const [artifact, ...duplicates] = await restarted.listArtifacts(accepted.id);
  assert.deepEqual(duplicates, []);
  assert.equal(await (await restarted.downloadArtifact(artifact.id)).text(), report.text);

  const other = await restarted.createConversation(bot.id);
  const distinct = await worker.postMessage(other.id, message, key);
  assert.notEqual(distinct.message.id, replay.message.id);
  assert.notEqual(distinct.runs[0].id, accepted.id);
  assert.deepEqual((await restarted.listRuns(other.id)).map(({ id }) => id), [distinct.runs[0].id]);
  await restarted.resolveAction((await pendingAction(restarted, distinct.runs[0].id)).id, denied);
  assert.equal((await finish(restarted, distinct.runs[0].id)).state, "succeeded");
  assert.deepEqual(await restarted.listArtifacts(distinct.runs[0].id), []);
  assert.deepEqual(executed, [accepted.id, distinct.runs[0].id]);
  t.diagnostic(JSON.stringify({ runId: accepted.id, messageId: replay.message.id, artifactId: artifact.id }));
});

test("HX-50 interrupted UTF-8 and action streams replay from independent cursors", { timeout: 25_000 }, async (t) => {
  const preview = "Packing 📦 the report";
  const { address, client } = await fixture(t, {
    async execute({ runId, input }, target) {
      if (input === "Approve the report") {
        target.onOutput(preview);
        return review(runId);
      }
      return result(runId, "Second task complete.");
    },
    async resume(runId) { return result(runId, "Report complete."); },
  });
  const bot = await client.createBot("Live report", "Track the report.", { enabledTools: ["save_text_artifact"] });
  const conversation = await client.createConversation(bot.id);
  const prior = await client.sendMessage(conversation.id, "Previous workbench entry", randomUUID());
  await finish(client, prior.id);
  const snapshot = await client.conversationRunSnapshot(conversation.id);
  const inbox = await client.actionInbox();
  assert.notEqual(snapshot.eventCursor, inbox.eventCursor);
  const conversationPath = `GET /v1/conversations/${conversation.id}/events`;
  const proxy = await faultProxy(t, address, new Map([
    [conversationPath, [{ marker: "📦", bytes: 2 }, { marker: '"state":"succeeded"', bytes: 10 }]],
    ["GET /v1/actions/events", [{ marker: '"type":"action.required"', bytes: 14 }]],
  ]));
  const first = await client.sendMessage(conversation.id, "Approve the report", randomUUID());
  const action = await pendingAction(client, first.id);
  const truncated = await Array.fromAsync(proxy.conversationEvents(conversation.id, snapshot.eventCursor, AbortSignal.timeout(8_000)));
  assert.deepEqual(truncated.map(({ state }) => state), ["queued", "running"]);
  const truncatedInbox = await Array.fromAsync(proxy.actionEvents(inbox.eventCursor, AbortSignal.timeout(8_000)));
  assert.deepEqual(truncatedInbox, []);

  const reopened = new HyperbotClient(address, token);
  const [required] = await through(reopened.actionEvents(inbox.eventCursor, AbortSignal.timeout(8_000)), (event) => event.actionId === action.id);
  assert.equal(required.type, "action.required");
  await reopened.resolveAction(action.id, approved);
  assert.equal((await finish(reopened, first.id)).output, "Report complete.");
  const second = await reopened.sendMessage(conversation.id, "Follow up", randomUUID());
  assert.equal((await finish(reopened, second.id)).output, "Second task complete.");

  const last = truncated.at(-1).id;
  // Simulate the workbench restoring a cursor saved one event before the disconnect.
  const interrupted = await Array.fromAsync(proxy.conversationEvents(conversation.id, last - 1, AbortSignal.timeout(8_000)));
  assert.equal(interrupted[0].id, last);
  assert(!interrupted.some(({ state }) => state === "succeeded"));
  const ended = ({ runId, state }) => runId === second.id && state === "succeeded";
  const tail = await through(reopened.conversationEvents(conversation.id, interrupted.at(-1).id, AbortSignal.timeout(8_000)), ended);
  const restored = deduplicate([...truncated, ...interrupted, ...tail]);
  const full = await through(client.conversationEvents(conversation.id, snapshot.eventCursor, AbortSignal.timeout(8_000)), ended);
  assert.deepEqual(restored, full);
  assert.equal(restored.filter(({ change }) => change?.delta === preview).length, 1);
  assert(!JSON.stringify(restored).includes("\ufffd"));

  const closed = (event) => event.type === "action.resolved" && event.actionId === action.id;
  const inboxTail = await through(reopened.actionEvents(required.id, AbortSignal.timeout(8_000)), closed);
  assert.deepEqual([required, ...inboxTail], await through(client.actionEvents(inbox.eventCursor, AbortSignal.timeout(8_000)), closed));
  assert.deepEqual((await reopened.actionInbox()).items, []);
  t.diagnostic(JSON.stringify({ runIds: [first.id, second.id], conversationCursor: restored.at(-1).id, inboxCursor: inboxTail.at(-1).id }));
});

test("HX-52 Chromium and the SDK settle the same approval once", { timeout: 40_000 }, async (t) => {
  const { address, client } = await fixture(t, {
    async execute({ runId }) { return review(runId); },
    async resume(runId, _continuation, [reply]) { return result(runId, reply.ok ? "Handover saved." : "Handover declined."); },
  });
  const bot = await client.createBot("Handover", "Prepare a report.", { enabledTools: ["save_text_artifact"] });
  const staff = await client.createUser("Outside reviewer");
  const application = await client.createApplication("Other application", ["bots"]);
  const outsider = new HyperbotClient(address, await client.issueAppCredential(application.id, staff.id));
  const accessKey = "nightly-browser-fixture";
  const chat = createChatApp({ baseUrl: address, credential: token, accessKey });
  t.after(() => chat.close());
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  const recording = await recordedContext(browser, "HX-52");
  t.after(async () => {
    try { await recording.close(); } finally { await browser.close(); }
  });
  const page = await recording.context.newPage();
  page.setDefaultTimeout(7500);
  await page.goto(await chat.listen({ host: "127.0.0.1", port: 0 }));
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("heading", { name: "Handover", exact: true }).waitFor();
  const card = page.getByRole("region", { name: "Approval required" });
  const workbench = new HyperbotClient(address, token);
  const receipts = [];
  for (const decision of [approved, denied]) {
    const input = decision === approved ? "Save the handover" : "Review the second handover";
    await page.getByRole("textbox", { name: "Message" }).fill(input);
    await page.getByRole("button", { name: /^Send/ }).click();
    await card.waitFor();
    const action = (await workbench.listActions()).find(({ toolName }) => toolName === "save_text_artifact");
    assert(action);
    await assert.rejects(outsider.resolveAction(action.id, approved), { status: 404, code: "action_not_found" });
    if (receipts.length) await assert.rejects(workbench.resolveAction(receipts[0].id, denied), { status: 409 });
    const path = `/api/actions/${action.id}`;
    const browserRequest = Promise.withResolvers();
    const release = Promise.withResolvers();
    await page.route(`**${path}`, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      browserRequest.resolve();
      await release.promise;
      await route.continue();
    });
    const response = page.waitForResponse((response) => new URL(response.url()).pathname === path && response.request().method() === "POST");
    await card.getByRole("button", { name: "Allow once" }).click();
    let receipt;
    try {
      await Promise.race([browserRequest.promise, sleep(7_500, undefined, { ref: false }).then(() => assert.fail("Chat did not submit the approval"))]);
      const workbenchResponse = workbench.resolveAction(action.id, decision);
      if (decision === approved) release.resolve();
      receipt = await workbenchResponse;
    } finally { release.resolve(); }
    const posted = await response;
    assert.equal(posted.status(), decision === approved ? 200 : 409);
    if (decision === approved) assert.deepEqual(await posted.json(), receipt);
    receipts.push(receipt);
    await page.unroute(`**${path}`);
    const finished = await finish(workbench, action.runId);
    assert.deepEqual(receipt.resolution, decision);
    assert.equal(finished.output, decision === approved ? "Handover saved." : "Handover declined.");
    assert.equal((await workbench.listArtifacts(action.runId)).length, decision === approved ? 1 : 0);
    const events = await Array.fromAsync(workbench.events(action.runId));
    assert.deepEqual(events.filter(({ type }) => type === "action.resolved").map(({ actionId }) => actionId), [action.id]);
    await card.waitFor({ state: "hidden" });
  }
  t.diagnostic(JSON.stringify({ receipts: receipts.map(({ id, runId, resolution }) => ({ id, runId, resolution })) }));
});

test("HX-53 binary upload receipt, same-name versions and scoped download revocation", { timeout: 20_000 }, async (t) => {
  const { address, client } = await fixture(t, {
    async execute({ runId }) { return result(runId, "Reviewed the attached version."); },
  });
  const files = [pdfWithText("Scanned draft"), pdfWithText("Signed final")];
  const [draftBytes, finalBytes] = files;
  const name = "contract.pdf";
  const key = randomUUID();
  const proxy = await faultProxy(t, address, new Map([["POST /v1/artifacts/uploads", ["drop-receipt"]]]));
  await assert.rejects(proxy.uploadArtifact(name, new Blob([draftBytes]), key), TypeError);
  const draft = await client.uploadArtifact(name, new Blob([draftBytes]), key);
  assert.deepEqual(await client.uploadArtifact(name, new Blob([draftBytes]), key), draft);
  await assert.rejects(client.uploadArtifact(name, new Blob([finalBytes]), key), { status: 409, code: "idempotency_conflict" });
  const final = await client.uploadArtifact(name, new Blob([finalBytes]), randomUUID());
  assert.notEqual(draft.id, final.id);
  const bot = await client.createBot("Document review", "Review signed documents.");
  const conversation = await client.createConversation(bot.id);
  const dispatch = await client.postMessage(conversation.id, { input: "Review the signed version", artifactIds: [final.id] }, randomUUID());
  const [run] = dispatch.runs;
  assert.equal((await finish(client, run.id)).state, "succeeded");
  assert.deepEqual(dispatch.message.artifacts.map(({ id }) => id), [final.id]);
  assert.deepEqual(await client.listInputArtifacts(run.id), [final]);

  const reviewApp = await client.createApplication("Review application", ["bots"]);
  const otherApp = await client.createApplication("Another application", ["bots"]);
  const recipient = await client.createUser("Reviewer");
  const another = await client.createUser("Another reviewer");
  const sdk = async (app, user) => new HyperbotClient(address, await client.issueAppCredential(app.id, user.id));
  const reviewer = await sdk(reviewApp, recipient);
  const wrongApplication = await sdk(otherApp, recipient);
  const wrongUser = await sdk(reviewApp, another);
  const ownerOnOtherApp = new HyperbotClient(address, await client.issueAppCredential(otherApp.id, (await client.currentUser()).id));
  await assert.rejects(ownerOnOtherApp.shareArtifact(final.id, reviewApp.id, recipient.id), { status: 404 });
  await assert.rejects(reviewer.downloadArtifact(final.id), { status: 404 });
  const share = await client.shareArtifact(final.id, reviewApp.id, recipient.id);
  assert.deepEqual(await client.listArtifactShares(final.id), [share]);
  assert.deepEqual(await reviewer.listSharedArtifacts(), [final]);
  for (const blocked of [wrongApplication, wrongUser]) await assert.rejects(blocked.downloadArtifact(final.id), { status: 404 });
  await assert.rejects(reviewer.downloadArtifact(draft.id), { status: 404 });
  await assert.rejects(reviewer.shareArtifact(final.id, otherApp.id, recipient.id), { status: 404 });
  const downloaded = Buffer.from(await (await reviewer.downloadArtifact(final.id)).arrayBuffer());
  const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
  assert.deepEqual(downloaded, finalBytes);
  assert.equal(digest(downloaded), digest(finalBytes));
  await client.revokeArtifactShare(final.id, share.id);
  assert.deepEqual(await reviewer.listSharedArtifacts(), []);
  await assert.rejects(reviewer.downloadArtifact(final.id), { status: 404 });
  assert.deepEqual(Buffer.from(await (await client.downloadArtifact(final.id)).arrayBuffer()), finalBytes);
  t.diagnostic(JSON.stringify({ runId: run.id, artifactId: final.id, sha256: digest(finalBytes) }));
});

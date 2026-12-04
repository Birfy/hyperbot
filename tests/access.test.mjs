import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { createApi } from "../packages/http/dist/api.js";
import { maxUploadBytes } from "../packages/contracts/dist/index.js";
import { Store } from "../packages/persistence/dist/store.js";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { HyperbotClient, HyperbotHttpError } from "../packages/sdk/dist/index.js";
import { revertApplicationCredentials } from "./support/legacy-db.mjs";

const adminToken = "access-test-owner-token";

async function serve(t, store, runtime = { execute: async () => assert.fail("Unexpected execution") }, configure) {
  const app = createApi({ store, runtime, token: adminToken, memories: store,
    retriever: new KeywordMemories(), compressor: new RecentTurns() });
  configure?.(app);
  t.after(() => app.close());
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  return { base, admin: new HyperbotClient(base, adminToken) };
}

test("framework request errors use safe API codes and retain HTTP status", async (t) => {
  const marker = "private-framework-fixture-value";
  const { base } = await serve(t, new Store(":memory:"), undefined, (app) => {
    app.get("/fixture-400", async () => {
      throw Object.assign(new Error(marker), { statusCode: 400, code: marker });
    });
    app.get("/fixture-500", async () => { throw new Error(marker); });
  });
  const auth = { authorization: `Bearer ${adminToken}` };
  const cases = [
    ["/v1/bots", { method: "POST", headers: { "content-type": "application/json" }, body: `{"name":${marker}` }, 400, "invalid_json"],
    ["/v1/bots", { method: "POST", headers: { "content-type": "application/xml" }, body: "<payload/>" }, 415, "unsupported_media_type"],
    ["/v1/bots", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "x".repeat(256_000) }) },
      413, "request_too_large"],
    ["/fixture-400", {}, 400, "invalid_request"],
    ["/fixture-500", {}, 500, "internal_error"],
    [`/missing/${marker}`, {}, 404, "route_not_found"],
  ];
  for (const [path, { headers, ...init }, status, error] of cases) {
    const response = await fetch(new URL(path, base), { ...init, headers: { ...auth, ...headers } });
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { error });
  }
  // The parser rejects the declared length immediately. Wait for the response
  // without writing a body, which can race the server closing the socket.
  const oversized = Promise.withResolvers();
  const upload = httpRequest(new URL("/v1/artifacts/uploads", base), { method: "POST",
    headers: { ...auth, "content-type": "application/octet-stream", "content-length": maxUploadBytes + 1,
      "idempotency-key": "oversized", "x-hyperbot-file-name": "large.bin", connection: "close" },
    signal: AbortSignal.timeout(4_000),
  }, (response) => {
    oversized.resolve(response);
  });
  upload.once("error", oversized.reject).end();
  const response = await oversized.promise;
  assert.equal(response.statusCode, 413);
  assert.deepEqual(JSON.parse(Buffer.concat(await Array.fromAsync(response)).toString()), { error: "upload_too_large" });
  await assert.rejects(new HyperbotClient(base, "incorrect").listBots(),
    (error) => error instanceof HyperbotHttpError && error.status === 401 && error.code === "unauthorized");
});

async function subscribe(base, path, token, origin, cursor) {
  const response = await fetch(new URL(path, base), { headers: {
    authorization: `Bearer ${token}`, origin, "last-event-id": String(cursor),
  }, signal: AbortSignal.timeout(4_000) });
  assert.equal(response.status, 200);
  const stream = response.body.getReader();
  const initial = await stream.read();
  assert.match(Buffer.from(initial.value).toString(), /^: connected/);
  return stream;
}

async function action(client, runId) {
  const deadline = AbortSignal.timeout(5_000);
  for (;;) {
    const [pending] = await client.listActions(runId);
    if (pending) return pending;
    const current = await client.getRun(runId);
    assert.ok(["queued", "running", "waiting_user"].includes(current.state), current.error);
    await sleep(25, undefined, { signal: deadline });
  }
}

test("workspace invitations bind one human credential to a registered app and offboarding revokes live access", async (t) => {
  const store = new Store(":memory:");
  const { base, admin } = await serve(t, store, {
    async execute(request) {
      return { protocol: 1, runId: request.runId, continuation: "workspace-review", tools: [{
        interruptId: "ask", callId: "one", name: "ask_user", parameters: { question: "Continue?" },
      }] };
    },
    async resume() { assert.fail("Removed workspace member resumed a task"); },
    async discard() {},
  });
  const north = await admin.createWorkspace("North");
  const south = await admin.createWorkspace("South");
  assert.deepEqual((await admin.listWorkspaces()).map(({ id }) => id), ["local-workspace", north.id, south.id]);
  const origin = "https://north.example.test";
  const control = await admin.createApplication("North workspace console", ["workspace", "bots", "groups"], { workspaceId: north.id, allowedOrigins: [origin] });
  const app = await admin.createApplication("North app", ["bots", "groups"], { workspaceId: north.id });
  const outsideApp = await admin.createApplication("South app", ["bots", "groups"], { workspaceId: south.id });
  const outside = await admin.createUser("South visitor", south.id);
  assert.equal(control.workspaceId, north.id);
  await assert.rejects(admin.issueAppCredential(app.id, outside.id), { status: 404 });
  await assert.rejects(admin.inviteWorkspaceMember("Invalid", outsideApp.id, { workspaceId: north.id }), { status: 404 });

  const invite = await admin.inviteWorkspaceMember("North administrator", control.id, { workspaceId: north.id, role: "admin" });
  await assert.rejects(HyperbotClient.acceptWorkspaceInvitation(base, invite.token), { status: 403, code: "origin_not_allowed" });
  const simultaneous = await Promise.allSettled([1, 2].map(() => HyperbotClient.acceptWorkspaceInvitation(base, invite.token, { origin })));
  const accepted = simultaneous.find(({ status }) => status === "fulfilled").value;
  assert.equal(simultaneous.filter(({ status }) => status === "fulfilled").length, 1);
  assert.equal(simultaneous.find(({ status }) => status === "rejected").reason.status, 404);
  assert.deepEqual(accepted.workspace, { ...north, role: "admin" });
  const supervisor = new HyperbotClient(base, accepted.token, { origin });
  assert.deepEqual(await supervisor.currentWorkspace(), accepted.workspace);
  assert.deepEqual((await supervisor.listWorkspaceMembers()).map(({ id }) => id), [accepted.user.id]);
  assert.deepEqual((await supervisor.listWorkspaceApplications()).map(({ id }) => id), [control.id, app.id]);
  assert.deepEqual(await supervisor.listWorkspaceInvitations(), [{ ...invite.invitation, status: "accepted" }]);
  await assert.rejects(supervisor.inviteWorkspaceMember("Outsider", outsideApp.id), { status: 404 });
  await assert.rejects(supervisor.inviteWorkspaceMember("Outsider", outsideApp.id, { workspaceId: south.id }), { status: 403 });
  const wrongScope = new HyperbotClient(base, await admin.issueAppCredential(app.id, accepted.user.id));
  await assert.rejects(wrongScope.inviteWorkspaceMember("Missing workspace scope", app.id), { status: 403 });
  await assert.rejects(wrongScope.listWorkspaceApplications(), { status: 403 });
  const revoked = await supervisor.inviteWorkspaceMember("Withdrawn", app.id);
  await supervisor.revokeWorkspaceInvitation(revoked.invitation.id);
  await assert.rejects(HyperbotClient.acceptWorkspaceInvitation(base, revoked.token), { status: 404 });
  const memberInvite = await supervisor.inviteWorkspaceMember("Analyst", app.id);
  const enrolled = await HyperbotClient.acceptWorkspaceInvitation(base, memberInvite.token);
  const member = new HyperbotClient(base, enrolled.token);
  assert.deepEqual(await member.currentWorkspace(), { ...north, role: "member" });
  await assert.rejects(member.listWorkspaceMembers(), { status: 403 });
  const service = await admin.createServicePrincipal("North service", accepted.user.id, north.id);
  await assert.rejects(admin.setServiceOperator(service.id, outside.id), { status: 400 });
  await assert.rejects(admin.createServicePrincipal("Invalid", outside.id, north.id), { status: 400 });
  const outsideClient = new HyperbotClient(base, await admin.issueAppCredential(outsideApp.id, outside.id));
  const group = await supervisor.createGroup("North room");
  await assert.rejects(supervisor.addGroupMember(group.id, "user", outside.id), { status: 404 });
  await assert.rejects(outsideClient.listGroupMessages(group.id), { status: 404 });
  await supervisor.addGroupMember(group.id, "user", enrolled.user.id);
  const bot = await supervisor.createBot("North Bot", "Ask for confirmation.");
  await supervisor.setBotTool(bot.id, "ask_user", true);
  await supervisor.addGroupMember(group.id, "bot", bot.id);
  const privateBot = await member.createBot("Personal Bot", "Run scheduled tasks.");
  const hook = await member.createWebhook({ name: "Private hook", botId: privateBot.id, instruction: "Process input" });
  const { runs: [run] } = await member.postGroupMessage(group.id, { input: "Request information", mentionedBotIds: [bot.id] }, randomUUID());
  const wait = await action(member, run.id);
  const events = await subscribe(base, `/v1/runs/${run.id}/events`, enrolled.token, origin, Number.MAX_SAFE_INTEGER);
  await supervisor.removeWorkspaceMember(enrolled.user.id);
  assert.equal((await events.read()).done, true);
  await assert.rejects(member.currentUser(), { status: 401 });
  await assert.rejects(member.resolveAction(wait.id, { decision: "answer", text: "Yes" }), { status: 401 });
  await assert.rejects(admin.issueAppCredential(app.id, enrolled.user.id), { status: 404 });
  assert.equal((await supervisor.getRun(run.id)).error, "execution_authorization_revoked");
  assert.ok((await supervisor.listWorkspaceMembers()).find(({ id }) => id === enrolled.user.id).removedAt);
  assert(!(await supervisor.listGroupMembers(group.id)).some(({ id }) => id === enrolled.user.id));
  const eventId = randomUUID();
  const stamp = String(Math.floor(Date.now() / 1000));
  const payload = "{}";
  const signature = createHmac("sha256", hook.secret).update(`${stamp}\n${eventId}\n${payload}`).digest("hex");
  assert.equal((await fetch(`${base}/v1/hooks/${hook.rule.id}`, { method: "POST", body: payload, headers: {
    "content-type": "application/json", "x-hyperbot-event-id": eventId, "x-hyperbot-timestamp": stamp, "x-hyperbot-signature": `v1=${signature}`,
  } })).status, 404);
});

test("sharing a workspace artifact grants only that file to one subject in one application", async (t) => {
  const attachmentRequests = [];
  const queuedInput = "Read the private attachment after the earlier task";
  let dispatchedRevokedAttachment = false;
  let resumedRevokedAttachment = false;
  const { base, admin } = await serve(t, new Store(":memory:"), {
    async execute(request) {
      if (request.input === queuedInput) {
        dispatchedRevokedAttachment = true;
        return { protocol: 1, runId: request.runId, output: "Finished without the attachment" };
      }
      const park = request.input === "Pause after reading the private attachment";
      if (request.input === "Read the private attachment" || park) {
        if (!park) attachmentRequests.push(request);
        assert(request.tools.some(({ name }) => name === "read_artifact"));
        return { protocol: 1, runId: request.runId, continuation: park ? "read-and-pause" : "read-artifact", tools: [{
          interruptId: "read", callId: "read-file", name: "read_artifact",
          parameters: { artifact_id: request.inputArtifacts[0].id },
        }] };
      }
      return { protocol: 1, runId: request.runId, continuation: "share-artifact", tools: [{
        interruptId: "save", callId: "report", name: "save_text_artifact", parameters: {
          name: "private.md", text: "# Authorized copy", format: "markdown",
        },
      }] };
    },
    async resume(runId, continuation, replies) {
      if (continuation === "read-and-pause") {
        assert.equal(JSON.parse(replies[0].content).text, "# Authorized copy");
        return { protocol: 1, runId, continuation: "file-confirmation", tools: [{
          interruptId: "confirm-file", callId: "confirm-file", name: "ask_user", parameters: { question: "Continue?" },
        }] };
      }
      if (continuation === "file-confirmation") resumedRevokedAttachment = true;
      const output = continuation === "read-artifact" ? JSON.parse(replies[0].content).text : "Saved";
      return { protocol: 1, runId, output };
    },
  });
  const workspace = await admin.createWorkspace("Reports");
  const outside = await admin.createWorkspace("Other");
  const writer = await admin.createUser("Writer", workspace.id);
  const recipient = await admin.createUser("Reviewer", workspace.id);
  const otherUser = await admin.createUser("Other reviewer", workspace.id);
  const foreign = await admin.createUser("Outside recipient", outside.id);
  const publishing = await admin.createApplication("Publisher", ["bots"], { workspaceId: workspace.id });
  const reader = await admin.createApplication("Reader", ["groups"], { workspaceId: workspace.id });
  const privateReaderApp = await admin.createApplication("Private reader", ["bots"], { workspaceId: workspace.id });
  const another = await admin.createApplication("Another client", ["bots", "groups"], { workspaceId: workspace.id });
  const outsider = await admin.createApplication("Outside", ["bots"], { workspaceId: outside.id });
  const credential = async (application, user) => new HyperbotClient(base, await admin.issueAppCredential(application.id, user.id));
  const owner = await credential(publishing, writer);
  const peer = await credential(reader, recipient);
  const wrongPerson = await credential(reader, otherUser);
  const wrongApp = await credential(another, recipient);
  const privateReader = await credential(privateReaderApp, recipient);
  const bot = await owner.createBot("Report", "Produce a file");
  await owner.setBotTool(bot.id, "save_text_artifact", true);
  const conversation = await owner.createConversation(bot.id);
  const run = await owner.sendMessage(conversation.id, "Prepare a private file", randomUUID());
  await owner.resolveAction((await action(owner, run.id)).id, { decision: "approve" });
  assert.equal((await owner.waitForRun(run.id, undefined, AbortSignal.timeout(5_000))).state, "succeeded");
  const [artifact] = await owner.listArtifacts(run.id);
  const reply = (await owner.conversationMessages(conversation.id)).find(({ runId }) => runId === run.id);
  assert.deepEqual(reply.artifacts.map(({ id }) => id), [artifact.id]);
  await assert.rejects(owner.shareArtifact(artifact.id, outsider.id, foreign.id), { status: 404, code: "workspace_recipient_not_found" });
  await assert.rejects(owner.shareArtifact(artifact.id, reader.id, foreign.id), { status: 404 });
  await assert.rejects(peer.downloadArtifact(artifact.id), { status: 404 });
  await assert.rejects(peer.previewArtifact(artifact.id), { status: 404, code: "artifact_not_found" });

  const share = await owner.shareArtifact(artifact.id, reader.id, recipient.id);
  assert.deepEqual(await owner.shareArtifact(artifact.id, reader.id, recipient.id), share);
  assert.deepEqual(await owner.listArtifactShares(artifact.id), [share]);
  assert.deepEqual(await peer.listSharedArtifacts(), [artifact]);
  assert.equal(await (await peer.downloadArtifact(artifact.id)).text(), "# Authorized copy");
  assert.deepEqual(await peer.previewArtifact(artifact.id), {
    id: artifact.id, name: artifact.name, mediaType: "text/markdown", text: "# Authorized copy", truncated: false,
  });
  for (const unauthorized of [wrongPerson, wrongApp]) {
    assert.deepEqual(await unauthorized.listSharedArtifacts(), []);
    await assert.rejects(unauthorized.downloadArtifact(artifact.id), { status: 404 });
    await assert.rejects(unauthorized.previewArtifact(artifact.id), { status: 404 });
  }
  await assert.rejects(peer.getRun(run.id), { status: 404 });
  await assert.rejects(peer.listArtifactShares(artifact.id), { status: 404 });
  await assert.rejects(peer.publishArtifact(artifact.id), { status: 404 });
  const group = await peer.createGroup("Recipients");
  await assert.rejects(peer.postGroupMessage(group.id, { input: "Forward unapproved file", artifactIds: [artifact.id] }, randomUUID()),
    { status: 404, code: "artifact_not_found" });
  const readerBot = await privateReader.createBot("Private reader", "Read authorized input.");
  await privateReader.setBotTool(readerBot.id, "ask_user", true);
  const privateChat = await privateReader.createConversation(readerBot.id);
  const input = { input: "Read the private attachment", artifactIds: [artifact.id] };
  await assert.rejects(privateReader.postMessage(privateChat.id, input, randomUUID()), { status: 404, code: "artifact_not_found" });
  await assert.rejects(privateReader.createRun(readerBot.id, input.input, randomUUID(), input), { status: 404, code: "artifact_not_found" });
  const privateShare = await owner.shareArtifact(artifact.id, privateReaderApp.id, recipient.id);
  await assert.rejects(wrongApp.postMessage(privateChat.id, input, randomUUID()), { status: 404, code: "artifact_not_found" });
  const withAttachment = await privateReader.postMessage(privateChat.id, input, "scoped-file");
  const [attached] = withAttachment.runs;
  const finish = (id) => privateReader.waitForRun(id, undefined, AbortSignal.timeout(5_000));
  assert.equal((await finish(attached.id)).output, "# Authorized copy");
  assert.deepEqual(withAttachment.message.artifacts.map(({ id }) => id), [artifact.id]);
  const material = { artifactIds: [artifact.id] };
  const standalone = await privateReader.createRun(readerBot.id, input.input, "standalone-file", { artifactIds: [artifact.id, artifact.id] });
  assert.equal(standalone.conversationId, null);
  assert.equal((await finish(standalone.id)).output, "# Authorized copy");
  assert.equal((await privateReader.createRun(readerBot.id, input.input, "standalone-file", material)).id, standalone.id);
  await assert.rejects(privateReader.createRun(readerBot.id, input.input, "standalone-file"), { status: 409, code: "idempotency_conflict" });
  await assert.rejects(privateReader.createRun(readerBot.id, input.input, "invalid-file", { artifactIds: ["bad id"] }),
    { status: 400, code: "invalid_artifact_references" });
  assert.deepEqual(attachmentRequests.map(({ inputArtifacts }) => inputArtifacts.map(({ id }) => id)), [[artifact.id], [artifact.id]]);
  assert.deepEqual((await privateReader.listInputArtifacts(standalone.id)).map(({ id }) => id), [artifact.id]);
  const chatMaterial = { ...material, conversationId: privateChat.id };
  const waiting = await privateReader.createRun(readerBot.id, "Pause after reading the private attachment", randomUUID(), chatMaterial);
  const fileConfirmation = await action(privateReader, waiting.id);
  const queued = await privateReader.createRun(readerBot.id, queuedInput, randomUUID(), chatMaterial);
  assert.equal((await privateReader.getRun(queued.id)).state, "queued");
  await owner.revokeArtifactShare(artifact.id, privateShare.id);
  await privateReader.resolveAction(fileConfirmation.id, { decision: "answer", text: "Continue" });
  const stopped = await finish(waiting.id);
  assert.deepEqual([stopped.state, stopped.error], ["interrupted", "input_artifact_context_unavailable"]);
  assert.equal((await privateReader.runSummary(waiting.id)).failureStage, "context");
  assert.equal(resumedRevokedAttachment, false);
  const interrupted = await finish(queued.id);
  assert.deepEqual([interrupted.state, interrupted.error], ["interrupted", "input_artifact_context_unavailable"]);
  assert.equal((await privateReader.runSummary(queued.id)).failureStage, "context");
  assert.equal(dispatchedRevokedAttachment, false);
  assert.deepEqual(await privateReader.listInputArtifacts(attached.id), []);
  assert.deepEqual(await privateReader.listInputArtifacts(standalone.id), []);
  assert.equal((await privateReader.createRun(readerBot.id, input.input, "standalone-file", material)).id, standalone.id);
  await assert.rejects(privateReader.createRun(readerBot.id, input.input, "new-standalone", material), { status: 404, code: "artifact_not_found" });
  assert.equal((await privateReader.postMessage(privateChat.id, input, "scoped-file")).message.id, withAttachment.message.id);
  await assert.rejects(privateReader.postMessage(privateChat.id, input, "next-file"), { status: 404, code: "artifact_not_found" });
  await owner.revokeArtifactShare(artifact.id, share.id);
  assert.deepEqual(await peer.listSharedArtifacts(), []);
  await assert.rejects(peer.downloadArtifact(artifact.id), { status: 404 });
  await assert.rejects(peer.previewArtifact(artifact.id), { status: 404 });
  assert.equal(await (await owner.downloadArtifact(artifact.id)).text(), "# Authorized copy");
});

test("a Bot share isolates app-private conversations and shared recall, and revocation stops parked tasks", async (t) => {
  const store = new Store(":memory:");
  const executions = [];
  const { base, admin } = await serve(t, store, {
    async execute(request) {
      executions.push(request);
      if (request.input === "Pause shared") return { protocol: 1, runId: request.runId, continuation: "shared-bot-review", tools: [{
        interruptId: "ask", callId: "one", name: "ask_user", parameters: { question: "Continue?" },
      }] };
      return { protocol: 1, runId: request.runId, output: "Finished" };
    },
    async resume() { assert.fail("A revoked Bot share resumed a task"); },
    async discard() {},
  });
  const ownerUser = await admin.createUser("Bot owner");
  const recipient = await admin.createUser("Recipient");
  const sourceApp = await admin.createApplication("Owner app", ["bots", "groups"]);
  const targetApp = await admin.createApplication("Recipient first app", ["bots", "groups", "computers"]);
  const secondApp = await admin.createApplication("Recipient second app", ["bots"]);
  const clientFor = async (application, user) => {
    const token = await admin.issueAppCredential(application.id, user.id);
    return { token, sdk: new HyperbotClient(base, token) };
  };
  const { sdk: owner } = await clientFor(sourceApp, ownerUser);
  const { sdk: peer, token: peerToken } = await clientFor(targetApp, recipient);
  const { sdk: peerOther } = await clientFor(secondApp, recipient);
  const bot = await owner.createBot("Shared Briefing", "Owner's instructions.");
  await owner.setBotTool(bot.id, "ask_user", true);
  await owner.setBotTool(bot.id, "propose_bot_memory", true);
  await owner.addMemory(bot.id, "Private owner preference", { pinned: true });
  await owner.addMemory(bot.id, "Shared group preference", { pinned: true, visibility: "shared" });
  const finish = (actor, id) => actor.waitForRun(id, undefined, AbortSignal.timeout(5_000));
  const ownChat = await owner.createConversation(bot.id);
  const ownRun = await owner.sendMessage(ownChat.id, "Owner-only conversation context", "old-owner-turn");
  assert.equal((await finish(owner, ownRun.id)).state, "succeeded");
  const share = await owner.shareBot(bot.id, targetApp.id, recipient.id);
  assert.deepEqual(await owner.listBotShares(bot.id), [share]);
  assert.equal((await peer.getBot(bot.id)).instructions, "");
  assert.equal((await peer.listBots())[0].shared, true);
  await assert.rejects(peerOther.getBot(bot.id), { status: 404 });
  await assert.rejects(peer.updateBot(bot.id, { name: "Unauthorized rename" }), { status: 404 });
  await assert.rejects(peer.listMemories(bot.id), { status: 404 });
  await assert.rejects(peer.botComputer(bot.id), { status: 404 });
  const inviteGroup = await peer.createGroup("Recipient group");
  await assert.rejects(peer.addGroupMember(inviteGroup.id, "bot", bot.id), { status: 404 });
  assert.deepEqual(await peer.listConversations(bot.id), []);

  const chat = await peer.createConversation(bot.id);
  await owner.shareBot(bot.id, secondApp.id, recipient.id);
  assert.deepEqual(await peerOther.listConversations(bot.id, { includePreview: true }), []);
  await assert.rejects(peerOther.sendMessage(chat.id, "Other app cannot read this chat", randomUUID()), { status: 404 });
  const independent = await peerOther.createRun(bot.id, "Second app input", "same-request-key");
  const sharedRun = await peer.sendMessage(chat.id, "First app input", "same-request-key");
  assert.notEqual(independent.id, sharedRun.id);
  assert.equal((await finish(peer, sharedRun.id)).state, "succeeded");
  assert.equal((await finish(peerOther, independent.id)).state, "succeeded");
  assert.deepEqual((await peer.listConversations(bot.id, { includePreview: true })).map(({ id, preview }) => [id, preview]),
    [[chat.id, "First app input"]]);
  assert.deepEqual(await peerOther.listConversations(bot.id, { includePreview: true }), []);
  await assert.rejects(owner.getRun(sharedRun.id), { status: 404 });
  await assert.rejects(peerOther.getRun(sharedRun.id), { status: 404 });
  await assert.rejects(peer.getRun(ownRun.id), { status: 404 });
  assert.deepEqual((await owner.runs()).items.map(({ run }) => run.id), [ownRun.id]);
  assert.deepEqual((await peer.runs()).items.map(({ run }) => run.id), [sharedRun.id]);
  const captured = executions.find(({ input }) => input === "First app input");
  assert.deepEqual(captured.memories, ["Shared group preference"]);
  assert.deepEqual(captured.history, []);
  assert.deepEqual(captured.tools.map(({ name }) => name), ["ask_user", "search_bot_memory"]);
  const change = await peer.sendMessage(chat.id, "Remember: another user's content", randomUUID());
  assert.match((await finish(peer, change.id)).output, /can only use Bot shared memories/);
  assert.equal((await owner.listMemories(bot.id)).length, 2);

  const parked = await peer.sendMessage(chat.id, "Pause shared", randomUUID());
  const pending = await action(peer, parked.id);
  const stream = await subscribe(base, `/v1/conversations/${chat.id}/events`, peerToken, "https://client.example.test", Number.MAX_SAFE_INTEGER);
  await owner.revokeBotShare(bot.id, share.id);
  assert.equal((await stream.read()).done, true);
  assert.equal(store.getRun(parked.id).error, "execution_authorization_revoked");
  await assert.rejects(peer.resolveAction(pending.id, { decision: "answer", text: "Continue" }), { status: 404 });
  await assert.rejects(peer.getBot(bot.id), { status: 404 });
  assert.equal((await peerOther.getBot(bot.id)).id, bot.id);
  assert.equal((await peerOther.getRun(independent.id)).state, "succeeded");
  assert.equal((await owner.getRun(ownRun.id)).state, "succeeded");
});

test("service credentials submit API, scheduled and signed runs and delegate intervention to a human with access", async (t) => {
  const token = adminToken;
  let now = Date.parse("2027-03-05T00:00:00Z");
  const store = new Store(":memory:");
  const runtime = {
    async execute(request) {
      return { protocol: 1, runId: request.runId, continuation: "approval", tools: [{
        interruptId: "save", callId: "file", name: "save_text_artifact",
        parameters: { name: "report.md", text: "# Results", format: "markdown" },
      }] };
    },
    async resume(runId, _continuation, replies) {
      assert.match(replies[0].content, /Artifact ID:/);
      return { protocol: 1, runId, output: "Report saved." };
    },
    async discard() {},
  };
  const app = createApi({ store, token, runtime, memories: store, retriever: new KeywordMemories(),
    compressor: new RecentTurns(), clock: () => now, schedulePollMs: 20 });
  t.after(() => app.close());
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const admin = new HyperbotClient(base, token);
  const reviewer = await admin.createUser("Reviewer");
  const observer = await admin.createUser("Observer");
  const service = await admin.createServicePrincipal("Morning reports", reviewer.id);
  assert.equal(service.kind, "service");
  await assert.rejects(admin.createServicePrincipal("Invalid", service.id), { status: 400, code: "invalid_service_operator" });
  const appForService = await admin.createApplication("Scheduler host", ["bots", "groups"]);
  const appForPeople = await admin.createApplication("Review workbench", ["bots", "groups"]);
  const appForPrivate = await admin.createApplication("Private only", ["bots"]);
  const credential = async (application, subject) => new HyperbotClient(base, await admin.issueAppCredential(application.id, subject.id));
  const robot = await credential(appForService, service);
  const human = await credential(appForPeople, reviewer);
  const foreign = await credential(appForPeople, observer);
  const privateOnly = await credential(appForPrivate, reviewer);
  assert.deepEqual(await robot.currentUser(), service);
  assert.deepEqual(await human.currentUser(), reviewer);
  await assert.rejects(robot.setServiceOperator(service.id, observer.id), { status: 403 });
  const bot = await robot.createBot("Writer", "Write reports");
  await robot.setBotTool(bot.id, "save_text_artifact", true);

  const direct = await robot.createRun(bot.id, "Write a private report", randomUUID());
  const directAction = await action(human, direct.id);
  assert.deepEqual(await robot.listActions(direct.id), []);
  await assert.rejects(robot.resolveAction(directAction.id, { decision: "approve" }), { status: 403, code: "human_action_required" });
  await assert.rejects(foreign.getRun(direct.id), { status: 404 });
  await assert.rejects(human.getBot(bot.id), { status: 404 });
  const directApproved = await human.resolveAction(directAction.id, { decision: "approve" });
  assert.equal(directApproved.resolvedBy, reviewer.id);
  assert.ok(Number.isFinite(Date.parse(directApproved.resolvedAt)));
  assert.deepEqual(await human.resolveAction(directAction.id, { decision: "approve" }), directApproved);
  assert.equal((await robot.waitForRun(direct.id, undefined, AbortSignal.timeout(5_000))).output, "Report saved.");
  const [directArtifact] = await human.listArtifacts(direct.id);
  assert.equal(await (await human.downloadArtifact(directArtifact.id)).text(), "# Results");

  const group = await robot.createGroup("Morning briefing");
  await robot.addGroupMember(group.id, "bot", bot.id);
  await robot.addGroupMember(group.id, "user", observer.id);
  const { message, runs: [groupChat] } = await robot.postGroupMessage(group.id,
    { input: "Write a group report", mentionedBotIds: [bot.id] }, randomUUID());
  assert.equal(message.authorSubjectKind, "service");
  assert.equal((await foreign.listGroupMessages(group.id))[0].authorSubjectKind, "service");
  assert.equal((await foreign.listGroupMembers(group.id)).find(({ id }) => id === service.id).subjectKind, "service");
  await assert.rejects(human.getRun(groupChat.id), { status: 404 });
  await robot.addGroupMember(group.id, "user", reviewer.id);
  const groupAction = await action(human, groupChat.id);
  assert.equal((await human.runSummary(groupChat.id)).delegated, true);
  assert.deepEqual(await foreign.listActions(groupChat.id), []);
  await assert.rejects(privateOnly.resolveAction(groupAction.id, { decision: "approve" }), { status: 404 });
  await admin.setServiceOperator(service.id, observer.id);
  await assert.rejects(human.getRun(direct.id), { status: 404 });
  assert.equal((await human.runSummary(groupChat.id)).canManage, false);
  await assert.rejects(human.resolveAction(groupAction.id, { decision: "approve" }), { status: 404 });
  assert.equal((await foreign.resolveAction(groupAction.id, { decision: "approve" })).resolvedBy, observer.id);
  assert.equal((await foreign.waitForRun(groupChat.id, undefined, AbortSignal.timeout(5_000))).state, "succeeded");

  const schedule = await robot.createSchedule({ name: "Daily report", botId: bot.id, groupId: group.id,
    instruction: "Scheduled report", startAtLocal: "2027-03-05T00:01", cadence: "daily", timeZone: "UTC" });
  now += 60_000;
  const deadline = AbortSignal.timeout(5_000);
  let occurrence;
  while (!(occurrence = (await robot.scheduleHistory(schedule.id)).find(({ mode }) => mode === "automatic"))) {
    await sleep(20, undefined, { signal: deadline });
  }
  assert.equal((await robot.getRun(occurrence.runId)).triggerSource, "schedule");
  await foreign.resolveAction((await action(foreign, occurrence.runId)).id, { decision: "approve" });
  assert.equal((await robot.waitForRun(occurrence.runId, undefined, deadline)).state, "succeeded");

  const hook = await robot.createWebhook({ name: "Incoming data", botId: bot.id, groupId: group.id, instruction: "Webhook report" });
  const stamp = String(Math.floor(Date.now() / 1000));
  const payload = "{}";
  const eventId = randomUUID();
  const signature = createHmac("sha256", hook.secret).update(`${stamp}\n${eventId}\n${payload}`).digest("hex");
  const received = await fetch(`${base}/v1/hooks/${hook.rule.id}`, { method: "POST", body: payload, headers: {
    "content-type": "application/json", "x-hyperbot-event-id": eventId, "x-hyperbot-timestamp": stamp,
    "x-hyperbot-signature": `v1=${signature}`,
  } });
  assert.equal(received.status, 202);
  const { runId } = await received.json();
  const webhookAction = await action(foreign, runId);
  await admin.setServiceOperator(service.id, null);
  await assert.rejects(foreign.resolveAction(webhookAction.id, { decision: "approve" }), { status: 404 });
  assert.equal((await robot.getRun(runId)).state, "waiting_user");
  await admin.setServiceOperator(service.id, reviewer.id);
  await human.resolveAction(webhookAction.id, { decision: "approve" });
  assert.equal((await robot.waitForRun(runId, undefined, AbortSignal.timeout(5_000))).state, "succeeded");
  const sources = (await human.listGroupMessages(group.id)).filter(({ authorId }) => authorId === service.id);
  assert.deepEqual(sources.map(({ source, authorSubjectKind }) => [source, authorSubjectKind]),
    [["chat", "service"], ["schedule", "service"], ["webhook", "service"]]);
  const events = human.groupEvents(group.id, 0, AbortSignal.timeout(5_000));
  try {
    const { value: event } = await events.next();
    assert.equal(event.type, "group.message.created");
    assert.equal(event.message.authorSubjectKind, "service");
  } finally { await events.return(); }
});

test("origin updates and credential revocation close event streams while approved applications retain the task", async (t) => {
  const resumes = [];
  const discarded = [];
  const { base, admin } = await serve(t, new Store(":memory:"), {
    async execute(request) {
      return { protocol: 1, runId: request.runId, continuation: "fixture", tools: [{
        interruptId: "ask", callId: "one", name: "ask_user", parameters: { question: "Which?" },
      }] };
    },
    async resume(runId, _continuation, replies) {
      resumes.push(runId);
      assert.match(replies[0].content, /Proceed/);
      return { protocol: 1, runId, output: "Finished" };
    },
    async discard(runId) { discarded.push(runId); },
  });
  const user = await admin.createUser("Coordinator");
  await assert.rejects(admin.createApplication("Invalid", ["bots"], { allowedOrigins: ["https://app.example.test/path"] }), { status: 400 });
  await assert.rejects(admin.createApplication("Wildcard", ["bots"], { allowedOrigins: ["*"] }), { status: 400 });
  const initialOrigin = "https://app.example.test";
  const nextOrigin = "https://agent.example.test:8443";
  const registered = await admin.createApplication("Origin-bound", ["bots", "groups"], {
    allowedOrigins: ["HTTPS://App.Example.test:443/", initialOrigin],
  });
  assert.deepEqual(registered.allowedOrigins, [initialOrigin]);
  const initial = await admin.createAppCredential(registered.id, user.id, "old server");
  const next = await admin.createAppCredential(registered.id, user.id, "new server");
  const other = await admin.createApplication("Headless", ["bots", "groups"]);
  const headless = new HyperbotClient(base, await admin.issueAppCredential(other.id, user.id));
  await assert.rejects(admin.revokeAppCredential(other.id, initial.credential.id), { status: 404 });
  assert.deepEqual(await admin.listAppCredentials(registered.id), [initial.credential, next.credential]);
  assert.deepEqual((await admin.listApplications()).map(({ id }) => id), [registered.id, other.id]);
  const wrong = new HyperbotClient(base, initial.token, { origin: "https://app.example.test.evil.test" });
  await assert.rejects(wrong.currentUser(), { status: 403, code: "origin_not_allowed" });
  await assert.rejects(new HyperbotClient(base, initial.token).currentUser(), { status: 403, code: "origin_not_allowed" });
  const first = new HyperbotClient(base, initial.token, { origin: initialOrigin });
  const bot = await first.createBot("Shared bot", "Ask once.");
  const conversation = await first.createConversation(bot.id);
  await first.setBotTool(bot.id, "ask_user", true);
  const run = await first.sendMessage(conversation.id, "Keep running", randomUUID());
  const pending = await action(first, run.id);
  const startsAt = Number.MAX_SAFE_INTEGER;
  const opening = await subscribe(base, `/v1/conversations/${conversation.id}/events`, initial.token, initialOrigin, startsAt);
  await admin.setApplicationOrigins(registered.id, [nextOrigin]);
  assert.equal((await opening.read()).done, true);
  assert.equal((await headless.getRun(run.id)).state, "waiting_user");
  await assert.rejects(first.getBot(bot.id), { status: 403, code: "origin_not_allowed" });

  const upgraded = new HyperbotClient(base, next.token, { origin: nextOrigin });
  assert.deepEqual(await upgraded.currentUser(), user);
  await assert.rejects(upgraded.listAppCredentials(registered.id), { status: 403, code: "owner_required" });
  const oldAtNewOrigin = new HyperbotClient(base, initial.token, { origin: nextOrigin });
  const group = await upgraded.createGroup("Group access");
  const groupStream = await subscribe(base, `/v1/groups/${group.id}/events`, initial.token, nextOrigin, startsAt);
  const runStream = await subscribe(base, `/v1/runs/${run.id}/events`, initial.token, nextOrigin, startsAt);
  await admin.revokeAppCredential(registered.id, initial.credential.id);
  assert.equal((await groupStream.read()).done, true);
  assert.equal((await runStream.read()).done, true);
  await assert.rejects(oldAtNewOrigin.currentUser(), { status: 401 });
  assert.ok((await admin.listAppCredentials(registered.id))[0].revokedAt);
  assert.equal((await upgraded.getRun(run.id)).state, "waiting_user");
  await upgraded.resolveAction(pending.id, { decision: "answer", text: "Proceed" });
  assert.equal((await headless.waitForRun(run.id, undefined, AbortSignal.timeout(5_000))).output, "Finished");

  const paused = await upgraded.sendMessage(conversation.id, "Disable while waiting", randomUUID());
  const abandoned = await action(upgraded, paused.id);
  await admin.disableApplication(registered.id);
  assert.equal((await headless.getRun(paused.id)).error, "execution_authorization_revoked");
  assert.deepEqual(await headless.listActions(paused.id), []);
  await assert.rejects(headless.resolveAction(abandoned.id, { decision: "answer", text: "Proceed" }), { status: 409 });
  assert.deepEqual(resumes, [run.id]);
  assert.deepEqual(discarded, [paused.id]);
  assert.equal((await admin.listApplications())[0].enabled, false);
  assert.equal((await headless.getBot(bot.id)).name, "Shared bot");
});

test("a credential revoked before an HTTP upload finishes cannot submit a command", { timeout: 12_000 }, async (t) => {
  const begins = Promise.withResolvers();
  const { base, admin } = await serve(t, new Store(":memory:"), undefined, (app) => {
    app.addHook("onRequest", async ({ headers }) => {
      if (headers["x-access-fixture"] === "stream") begins.resolve();
    });
  });
  const user = await admin.createUser("Uploader");
  const registration = await admin.createApplication("Uploader", ["bots"]);
  const issued = await admin.createAppCredential(registration.id, user.id);
  const sibling = new HyperbotClient(base, await admin.issueAppCredential(registration.id, user.id));
  const text = JSON.stringify({ name: "Must not be created", instructions: "Test" });
  const completed = Promise.withResolvers();
  const upload = httpRequest(new URL("/v1/bots", base), { method: "POST", headers: {
    authorization: `Bearer ${issued.token}`, "content-type": "application/json",
    "content-length": Buffer.byteLength(text), "x-access-fixture": "stream",
  }, signal: AbortSignal.timeout(5_000) }, (result) => {
    result.resume();
    completed.resolve(result.statusCode);
  });
  upload.on("error", completed.reject);
  upload.write(text.slice(0, -1));
  await begins.promise;
  await admin.revokeAppCredential(registration.id, issued.credential.id);
  upload.end(text.slice(-1));
  assert.equal(await completed.promise, 401);
  assert.deepEqual(await sibling.listBots(), []);
});

test("v22 application credentials retain their bearer tokens and gain independently revocable IDs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hyperbot-access-v22-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "hyperbot.sqlite");
  const before = new Store(path);
  const user = before.access.createUser("Existing member");
  const source = before.access.createApplication("Existing app", ["bots"]);
  const previous = before.access.issueCredential(source.id, user.id);
  before.close();
  const legacy = new DatabaseSync(path);
  try {
    revertApplicationCredentials(legacy);
    legacy.exec("PRAGMA user_version = 22");
  } finally { legacy.close(); }
  const { base, admin } = await serve(t, new Store(path));
  const original = new HyperbotClient(base, previous.token);
  assert.deepEqual(await original.currentUser(), user);
  assert.deepEqual((await admin.listApplications())[0].allowedOrigins, []);
  const [credential] = await admin.listAppCredentials(source.id);
  assert.notEqual(credential.id, previous.credential.id);
  assert.deepEqual([credential.userId, credential.createdAt], [user.id, null]);
  await admin.revokeAppCredential(source.id, credential.id);
  await assert.rejects(original.currentUser(), { status: 401 });
});

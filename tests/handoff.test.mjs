import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { modelReply } from "./support/openai.mjs";
import { start, stop } from "./support/process.mjs";
import { writeProfile } from "./support/profiles.mjs";

test("HX-54 Agent Core retries one child and restores only its pending group delivery", { timeout: 55_000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-handoff-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const privateTask = "Write using the selected file only";
  const privateSummary = "Summarize the selected report";
  const chosenText = `${"Data🌱".repeat(340)}Selected data`;
  const reviewedText = "Verified the selected data.";
  let editorId;
  let omittedId;
  let childStarts = 0;
  let rootStarts = 0;
  const retryStarted = Promise.withResolvers();
  const continueRetry = Promise.withResolvers();
  const childContexts = [];
  const toolResults = [];
  const requests = [];
  const model = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    if (body.messages.some(({ content }) => typeof content === "string" && content.includes('"decision":"ignore|respond|intervene"'))) {
      modelReply(response, body, { role: "assistant", content: '{"decision":"respond","effort":"quick","reason":"fixture"}' },
        { id: "handoff-participation", model: "handoff-fixture" });
      return;
    }
    const user = body.messages.findLast(({ role }) => role === "user")?.content;
    const context = user?.startsWith("{") ? JSON.parse(user) : { current_request: user };
    const results = new Map(body.messages.filter(({ role }) => role === "tool").map((entry) => [entry.tool_call_id, entry.content]));
    const reply = { role: "assistant", content: "Delivery is complete." };
    function call(id, name, args) {
      reply.content = null;
      reply.tool_calls = [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }];
    }
    function fileId(id) { return results.get(id)?.match(/Artifact ID: ([a-f0-9-]{36})/)?.[1]; }
    requests.push(context);
    if (context.current_request === "Research, then hand off") {
      if (!results.size) rootStarts++;
      if (!results.has("chosen")) call("chosen", "save_text_artifact", { name: "Selected.md", text: chosenText, format: "markdown" });
      else if (!results.has("omitted")) call("omitted", "save_text_artifact", { name: "Retain.md", text: "For the parent task only", format: "markdown" });
      else {
        omittedId = fileId("omitted");
        call("handoff", "delegate", { bot_id: editorId, instruction: privateTask, summary: privateSummary, artifact_ids: [fileId("chosen")] });
      }
    } else if (context.current_request === privateTask) {
      if (!results.size) {
        childContexts.push(context);
        if (++childStarts === 1) {
          response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "fixture child failure" } }));
          return;
        }
        if (childStarts === 2) {
          retryStarted.resolve();
          await continueRetry.promise;
        }
      }
      const selected = context.input_artifacts?.[0]?.id;
      if (!results.has("deny-read")) call("deny-read", "read_artifact", { artifact_id: omittedId });
      else if (!results.has("first-page")) call("first-page", "read_artifact", { artifact_id: selected });
      else if (!results.has("next-page")) call("next-page", "read_artifact", { artifact_id: selected, offset: 1000 });
      else if (!results.has("review-artifact")) call("review-artifact", "save_text_artifact",
        { name: "Review.md", format: "markdown", text: reviewedText });
      else toolResults.push([...results.values()]);
    } else if (context.current_request === "Check the content version of the referenced file") {
      if (!results.has("check-version")) call("check-version", "read_artifact", { artifact_id: context.input_artifacts[0].id });
      else reply.content = results.get("check-version");
    } else if (context.current_request === "Reject unauthorized handoff" && !results.size) {
      call("forbidden-handoff", "delegate", { bot_id: editorId, instruction: "No", summary: "No", artifact_ids: [omittedId] });
    }
    modelReply(response, body, reply, { id: `handoff-${requests.length}`, model: "handoff-fixture" });
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    continueRetry.resolve();
    return new Promise((resolve) => model.close(resolve));
  });
  const workerToken = "handoff-test-worker-token-local";
  const apiToken = "handoff-test-owner-token-local";
  const startWorker = () => start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: "handoff-fixture",
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, HYPERBOT_MODEL_KEY: "loopback-fixture",
  }, "Hyperbot worker listening at ");
  let worker = await startWorker();
  const extension = join(folder, "publisher.mjs");
  await writeFile(extension, `
    const port = { id: "group-result-publisher" };
    export default { apiVersion: 1, id: "delivery-fault", version: "1", plugins: [{
      id: "review-publisher", version: "1", provides: [port],
      activate(host) {
        host.provide(port, { id: "review-publisher", version: "1",
          publish({ delivery }, commit) {
            const messageId = commit();
            if (delivery.runId === process.env.HYPERBOT_TEST_DELIVERY_RUN && delivery.attempts === 0) {
              throw new Error("Injected failure after writing the local message");
            }
            return messageId;
          },
        });
      },
    }] };
  `);
  const profile = await writeProfile(folder, [extension]);
  const openHost = (deliveryRun = "") => start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_PORT: "0", HYPERBOT_API_TOKEN: apiToken, HYPERBOT_WORKER_TOKEN: workerToken,
    HYPERBOT_WORKER_URL: worker.address, HYPERBOT_DB: join(folder, "hyperbot.sqlite"), HYPERBOT_PROFILE: profile,
    HYPERBOT_TEST_DELIVERY_RUN: deliveryRun,
  }, "Hyperbot API listening at ");
  let host = await openHost();
  let owner = new HyperbotClient(host.address, apiToken);
  const observerUser = await owner.createUser("Observer");
  const observerApp = await owner.createApplication("Group access", ["groups"]);
  const observerKey = await owner.issueAppCredential(observerApp.id, observerUser.id);
  let observer = new HyperbotClient(host.address, observerKey);
  const group = await owner.createGroup("Report");
  const otherGroup = await owner.createGroup("Other");
  const scout = await owner.createBot("Scout", "Research the task.");
  const editor = await owner.createBot("Editor", "Deliver the report.");
  editorId = editor.id;
  await owner.addGroupMember(group.id, "bot", scout.id);
  await owner.addGroupMember(group.id, "bot", editor.id);
  await owner.addGroupMember(group.id, "user", observerUser.id);
  await owner.setBotTool(scout.id, "save_text_artifact", true);
  await owner.setBotTool(editor.id, "save_text_artifact", true);
  const finish = (runId) => owner.waitForRun(runId, undefined, AbortSignal.timeout(12_000));
  const parent = (await owner.postGroupMessage(group.id, {
    input: "Research, then hand off", mentionedBotIds: [scout.id], handoffBotId: editor.id,
  }, randomUUID())).runs[0];
  for (const name of ["Selected.md", "Retain.md"]) {
    let action;
    const signal = AbortSignal.timeout(9_000);
    while (!action) {
      [action] = await owner.listActions(parent.id);
      if (!action) {
        const { state, error } = await owner.getRun(parent.id);
        assert.ok(["queued", "running", "waiting_user"].includes(state), `Parent reached ${state}: ${error}\n${worker.diagnostics()}`);
        await sleep(35, undefined, { signal });
      }
    }
    assert.equal(action.parameters.name, name);
    await owner.resolveAction(action.id, { decision: "approve" });
  }

  const failed = await finish(parent.id);
  assert.equal(failed.state, "failed", worker.diagnostics());
  const child = await owner.getRun(failed.childRunId);
  assert.equal(child.parentRunId, parent.id);
  assert.equal(child.botId, editor.id);
  assert.equal(child.input, parent.input);
  const [chosen, omitted] = await owner.listArtifacts(parent.id);
  assert.equal(omitted.id, omittedId);
  assert.deepEqual((await owner.listInputArtifacts(child.id)).map(({ id }) => id), [chosen.id]);
  assert.deepEqual(await observer.listInputArtifacts(child.id), []);
  assert.equal((await owner.runSummary(child.id)).canRetryHandoff, true);
  assert.equal((await observer.runSummary(child.id)).canRetryHandoff, false);
  await assert.rejects(observer.retryHandoff(child.id, randomUUID()), { status: 404 });
  await assert.rejects(observer.downloadArtifact(chosen.id), { status: 404 });
  assert.equal(await (await owner.downloadArtifact(chosen.id)).text(), chosenText);
  assert.equal((await owner.listGroupMessages(group.id)).length, 1);

  await stop(host.child);
  host = await openHost(child.id);
  owner = new HyperbotClient(host.address, apiToken);
  observer = new HyperbotClient(host.address, observerKey);
  assert.deepEqual((await owner.listInputArtifacts(child.id)).map(({ id }) => id), [chosen.id]);
  const retryKey = randomUUID();
  let workbench = new HyperbotClient(host.address, apiToken);
  const retried = await Promise.all([owner.retryHandoff(child.id, retryKey, 0), workbench.retryHandoff(child.id, retryKey, 0)]);
  assert.deepEqual(retried.map(({ id, attempt }) => [id, attempt]), [[child.id, 1], [child.id, 1]]);
  await retryStarted.promise;
  try {
    await assert.rejects(observer.cancelRun(child.id, 0), { status: 404, code: "run_not_found" });
    for (const previous of [failed, child]) {
      await assert.rejects(owner.cancelRun(previous.id, previous.attempt ?? 0), { status: 409, code: "run_attempt_changed" });
    }
    assert.equal((await owner.getRun(parent.id)).state, "waiting_child");
    assert.equal((await owner.getRun(child.id)).state, "running");
  } finally { continueRetry.resolve(); }
  const approvalDeadline = AbortSignal.timeout(8_000);
  let reviewApproval;
  while (!(reviewApproval = (await owner.listActions(child.id))[0])) await sleep(30, undefined, { signal: approvalDeadline });
  assert.equal(reviewApproval.parameters.name, "Review.md");
  await assert.rejects(observer.resolveAction(reviewApproval.id, { decision: "approve" }), { status: 404 });
  const [approvalReceipt, repeatedApproval] = await Promise.all([
    owner.resolveAction(reviewApproval.id, { decision: "approve" }), workbench.resolveAction(reviewApproval.id, { decision: "approve" }),
  ]);
  assert.deepEqual(approvalReceipt, repeatedApproval);
  const final = await finish(parent.id);
  assert.equal(final.state, "succeeded", worker.diagnostics());
  assert.equal(final.attempt, 1);
  assert.equal(final.childRunId, child.id);
  assert.equal((await owner.runContext(child.id, 0)).attempt, 0);
  assert.equal((await owner.runContext(child.id)).attempt, 1);
  assert.equal((await owner.retryHandoff(child.id, retryKey)).state, "succeeded");
  assert.equal((await owner.runSummary(child.id)).canRetryHandoff, false);
  const childEvents = await Array.fromAsync(owner.events(child.id));
  assert.equal(childEvents.filter(({ type, actionId }) => type === "action.resolved" && actionId === reviewApproval.id).length, 1);
  assert.deepEqual(childEvents.filter(({ type, state }) => type === "run.state_changed" && (state === "failed" || state === "succeeded"))
    .map(({ state, attempt }) => [state, attempt ?? 0]), [["failed", 0], ["succeeded", 1]]);
  const groupAttempts = [];
  for await (const event of observer.groupEvents(group.id, 0, AbortSignal.timeout(8_000))) {
    if (event.type !== "group.run.state_changed" || event.run.id !== child.id) continue;
    if (event.run.state === "failed" || event.run.state === "succeeded") groupAttempts.push([event.run.state, event.run.attempt]);
    if (event.run.state === "succeeded") break;
  }
  assert.deepEqual(groupAttempts, [["failed", 0], ["succeeded", 1]]);
  assert.equal(rootStarts, 1);
  assert.equal(childStarts, 2);
  assert.deepEqual(childContexts[0], childContexts[1]);
  assert.equal(childContexts[1].handoff.output, privateSummary);
  assert.deepEqual(childContexts[1].input_artifacts.map(({ id }) => id), [chosen.id]);
  assert.equal(toolResults.length, 1);
  const [denied, first, rest] = toolResults[0];
  assert.match(denied, /could not complete/i);
  assert.equal(JSON.parse(first).next_offset, 1000);
  assert.equal(JSON.parse(first).text + JSON.parse(rest).text, chosenText);
  assert.equal(JSON.parse(rest).next_offset, null);
  const reviews = await owner.listArtifacts(child.id);
  assert.equal(reviews.length, 1);
  const [review] = reviews;
  const [reply] = await owner.listResultDeliveries(child.id);
  assert.deepEqual([reply.status, reply.attempts, reply.artifactId], ["pending", 1, null]);
  assert.equal((await observer.listGroupMessages(group.id)).length, 1);
  await assert.rejects(observer.downloadArtifact(review.id), { status: 404 });
  await assert.rejects(owner.publishArtifact(review.id), { status: 503, code: "result_delivery_pending" });
  const deliveries = await owner.listResultDeliveries(child.id);
  assert.deepEqual(deliveries.map(({ artifactId, status }) => [artifactId, status]), [[null, "pending"], [review.id, "pending"]]);
  const { eventCursor: deliveryCursor } = await owner.runs({ includeEventCursor: true });
  assert(deliveryCursor);
  const beforeDelivery = requests.length;
  await stop(host.child);
  await stop(worker.child);
  worker = await startWorker();
  host = await openHost(child.id);
  owner = new HyperbotClient(host.address, apiToken);
  observer = new HyperbotClient(host.address, observerKey);
  workbench = new HyperbotClient(host.address, apiToken);
  assert.equal((await owner.getRun(child.id)).state, "succeeded");
  assert.deepEqual(await owner.listResultDeliveries(child.id), deliveries);
  assert.deepEqual(await owner.listArtifacts(child.id), [review]);
  await assert.rejects(observer.downloadArtifact(review.id), { status: 404 });
  await assert.rejects(observer.retryResultDelivery(child.id, deliveries[0].id), { status: 404 });
  for (const delivery of deliveries) {
    const [published, replay, approval] = await Promise.all([
      owner.retryResultDelivery(child.id, delivery.id), workbench.retryResultDelivery(child.id, delivery.id),
      workbench.resolveAction(reviewApproval.id, { decision: "approve" }),
    ]);
    assert.deepEqual(published, replay);
    assert.deepEqual([published.status, published.attempts], ["published", 2]);
    assert.deepEqual(approval, approvalReceipt);
  }
  const publishedEvents = [];
  for await (const event of owner.events(child.id, deliveryCursor, AbortSignal.timeout(8_000), { follow: true })) {
    if (event.type !== "run.delivery_changed") continue;
    publishedEvents.push(event.delivery);
    if (publishedEvents.length === deliveries.length) break;
  }
  assert.deepEqual(publishedEvents,
    deliveries.map(({ id, artifactId }) => ({ id, artifactId, status: "published" })));
  const deliveryEvents = await Array.fromAsync(owner.events(child.id, deliveryCursor));
  assert.deepEqual(deliveryEvents.filter(({ type }) => type === "artifact.published").map(({ artifactId }) => artifactId), [review.id]);
  assert(!deliveryEvents.some(({ type }) => type === "action.resolved" || type === "run.state_changed"));
  assert.equal(requests.length, beforeDelivery);
  assert.equal(await (await observer.downloadArtifact(review.id)).text(), reviewedText);
  assert.deepEqual((await owner.listGroupMessages(group.id)).filter(({ authorKind }) => authorKind === "bot")
    .filter(({ source }) => source !== "artifact").map(({ authorId, runId }) => [authorId, runId]), [[editor.id, child.id]]);
  assert.equal((await observer.listGroupMessages(group.id)).filter(({ source, artifacts }) =>
    source === "artifact" && artifacts.some(({ id }) => id === review.id)).length, 1);

  const rejected = (await owner.postGroupMessage(group.id, {
    input: "Reject unauthorized handoff", mentionedBotIds: [scout.id], handoffBotId: editor.id,
  }, randomUUID())).runs[0];
  const none = await finish(rejected.id);
  assert.equal(none.error, "handoff_invalid");
  assert.equal(none.childRunId, null);
  assert.deepEqual((await observer.listGroupArtifacts(group.id)).map(({ id }) => id), [review.id]);
  await owner.publishArtifact(chosen.id);
  await owner.publishArtifact(chosen.id);
  const publication = (await observer.listGroupMessages(group.id)).filter(({ source }) => source === "artifact");
  assert.deepEqual(publication.flatMap(({ artifacts }) => artifacts.map(({ id }) => id)).sort(), [review.id, chosen.id].sort());
  assert.deepEqual((await observer.listGroupArtifacts(group.id)).map(({ id }) => id).sort(), [chosen.id, review.id].sort());
  const params = { input: "Check the reference", mentionedBotIds: [editor.id], artifactIds: [chosen.id] };
  await assert.rejects(owner.postGroupMessage(otherGroup.id, { ...params, mentionedBotIds: [] }, randomUUID()), { status: 404 });
  await assert.rejects(observer.postGroupMessage(group.id, { ...params, artifactIds: [omitted.id] }, randomUUID()), { status: 404 });
  const key = randomUUID();
  const referenced = await observer.postGroupMessage(group.id, params, key);
  assert.deepEqual(referenced.message.artifacts.map(({ id }) => id), [chosen.id]);
  assert.equal((await observer.postGroupMessage(group.id, params, key)).runs[0].id, referenced.runs[0].id);
  await assert.rejects(observer.postGroupMessage(group.id, { ...params, artifactIds: [] }, key), { status: 409 });
  assert.equal((await finish(referenced.runs[0].id)).state, "succeeded");
  assert.deepEqual(requests.at(-1).input_artifacts.map(({ id }) => id), [chosen.id]);

  const chosenPath = join(folder, "artifacts", chosen.id);
  await writeFile(chosenPath, Buffer.alloc(Buffer.byteLength(chosenText), 0x58));
  try {
    const corrupted = await observer.postGroupMessage(group.id, { ...params, input: "Check the content version of the referenced file" }, randomUUID());
    assert.match((await finish(corrupted.runs[0].id)).output, /could not complete/i);
  } finally {
    await writeFile(chosenPath, chosenText);
  }
  await owner.removeGroupMember(group.id, "user", observerUser.id);
  await assert.rejects(observer.listGroupArtifacts(group.id), { status: 404 });
  await assert.rejects(observer.downloadArtifact(chosen.id), { status: 404 });
});

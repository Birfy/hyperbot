import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { createApi } from "../apps/server/dist/api.js";
import { WorkerRuntime } from "../apps/server/dist/runtime.js";
import { Store } from "../apps/server/dist/store.js";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { modelReply } from "./support/openai.mjs";
import { start } from "./support/process.mjs";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKz0AAAAASUVORK5CYII=";

test("uploaded text and images reach the Worker, and group uploads are shared only by sending", { timeout: 35_000 }, async (t) => {
  const requests = [];
  let image, note;
  const model = createServer(async (request, response) => {
    const chunks = await Array.fromAsync(request);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push(body);
    const sent = new Set(body.messages.flatMap(({ tool_calls = [] }) => tool_calls.map(({ id }) => id)));
    const next = !sent.has("read-image") ? ["read-image", image.id] : !sent.has("read-note") ? ["read-note", note.id] : undefined;
    const message = next ? { role: "assistant", content: null, tool_calls: [{
      id: next[0], type: "function", function: { name: "read_artifact", arguments: JSON.stringify({ artifact_id: next[1] }) },
    }] } : { role: "assistant", content: "Read both files." };
    modelReply(response, body, message, { id: randomUUID(), model: "upload-fixture" });
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  t.after(() => new Promise((resolve) => model.close(resolve)));
  const workerToken = "hyperbot-upload-worker-fixture";
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "workers/agent/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL_ACCEPTS_IMAGES: "1",
    HYPERBOT_MODEL: "upload-fixture", HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, HYPERBOT_MODEL_KEY: "fixture",
  }, "Hyperbot worker listening at ");
  const store = new Store(":memory:");
  const token = "hyperbot-upload-owner-fixture";
  const app = createApi({ store, token, runtime: new WorkerRuntime(new URL(worker.address), workerToken),
    memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories(), persistentAgent: true });
  t.after(() => app.close());
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const admin = new HyperbotClient(base, token);
  const bot = await admin.createBot("Reader", "Read attachments.");
  const conversation = await admin.createConversation(bot.id);
  const photo = new Blob([Buffer.from(png, "base64")]);
  const group = await admin.createGroup("Working group");
  const elsewhere = await admin.createGroup("Other group");
  const guestUser = await admin.createUser("Group guest");
  const registration = await admin.createApplication("Group fixture", ["bots", "groups"]);
  const guest = new HyperbotClient(base, await admin.issueAppCredential(registration.id, guestUser.id));
  await admin.addGroupMember(group.id, "user", guestUser.id);
  assert((await admin.capabilities()).features.includes("artifact-uploads"));

  image = await admin.uploadArtifact("样图.png", photo, "image");
  assert.deepEqual([image.mediaType, image.runId], ["image/png", null]);
  assert.deepEqual(await admin.uploadArtifact("样图.png", photo, "image"), image);
  await assert.rejects(admin.uploadArtifact("changed.png", photo, "image"), { status: 409 });
  await assert.rejects(guest.artifactImage(image.id), { status: 404 });
  assert.deepEqual(Buffer.from(await (await admin.artifactImage(image.id)).arrayBuffer()), Buffer.from(png, "base64"));
  note = await admin.uploadArtifact("notes.md", new Blob(["Attachment contents for the model."]), "note");
  assert.equal((await admin.previewArtifact(note.id)).text, "Attachment contents for the model.");
  const { message, runs: [run] } = await admin.postMessage(conversation.id, {
    input: "Read these files", artifactIds: [image.id, note.id],
  }, "chat");
  assert.deepEqual(new Set(message.artifacts.map(({ id }) => id)), new Set([image.id, note.id]));
  const result = await admin.waitForRun(run.id, undefined, AbortSignal.timeout(10_000));
  assert.equal(result.output, "Read both files.", worker.diagnostics());
  assert(JSON.stringify(requests.at(-1).messages).includes(`data:image/png;base64,${png}`));
  assert(JSON.stringify(requests.at(-1).messages).includes("Attachment contents for the model."));

  const upload = await admin.uploadArtifact("group.png", photo, "group-image", group.id);
  await assert.rejects(guest.downloadArtifact(upload.id), { status: 404 });
  await assert.rejects(admin.postGroupMessage(elsewhere.id, { input: "Wrong room", artifactIds: [upload.id] }, "wrong"), { status: 404 });
  await assert.rejects(admin.postGroupMessage(group.id, { input: "Private photo", artifactIds: [image.id] }, "private"), { status: 404 });
  const post = { input: "Shared photo", artifactIds: [upload.id] };
  const sent = await admin.postGroupMessage(group.id, post, "shared");
  assert.equal(sent.message.artifacts[0].id, upload.id);
  assert.equal((await admin.postGroupMessage(group.id, post, "shared")).message.id, sent.message.id);
  assert.deepEqual(Buffer.from(await (await guest.downloadArtifact(upload.id)).arrayBuffer()), Buffer.from(png, "base64"));
  assert((await guest.listGroupArtifacts(group.id)).some(({ id }) => id === upload.id));
  await admin.removeGroupMember(group.id, "user", guestUser.id);
  await assert.rejects(guest.artifactImage(upload.id), { status: 404 });
});

import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { writeProfile } from "./support/profiles.mjs";
import { maxUploadBytes } from "../packages/contracts/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { modelReply } from "./support/openai.mjs";
import { rgbPng } from "./support/png.mjs";
import { start, stop } from "./support/process.mjs";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKz0AAAAASUVORK5CYII=";

test("uploaded text, images and plugin-read files reach Agent Core with attachment authorization", { timeout: 45_000 }, async (t) => {
  const requests = [];
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-attachment-reader-"));
  const extension = join(folder, "attachment-reader.mjs");
  const reads = join(folder, "reads.log");
  t.after(() => rm(folder, { recursive: true, force: true }));
  await writeFile(extension, `
    import { appendFile } from "node:fs/promises";
    const reader = { id: "attachment-text-reader" };
    const provider = {
      id: "sample-document", version: "1", supports: ({ name }) => name.endsWith(".sample"),
      async read(file, bytes, offset, signal) {
        signal.throwIfAborted();
        const words = new TextDecoder().decode(bytes).split("|");
        await appendFile(${JSON.stringify(reads)}, file.id + ":" + offset + "\\n");
        return { text: words[offset ? 1 : 0], nextOffset: offset ? null : words[0].length };
      },
    };
    export default { apiVersion: 1, id: "fixture-reader", version: "1", plugins: [{
      id: "fixture-attachment-reader", version: "1", provides: [reader], activate(host) { host.provide(reader, provider); },
    }] };
  `);
  let image, note, file, detached;
  const model = createServer(async (request, response) => {
    const chunks = await Array.fromAsync(request);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push(body);
    const sent = new Set(body.messages.flatMap(({ tool_calls = [] }) => tool_calls.map(({ id }) => id)));
    const next = [["read-image", image.id], ["read-note", note.id], ["read-file", file.id], ["read-next", file.id, 13],
      ["read-detached", detached.id]].find(([id]) => !sent.has(id));
    const message = next ? { role: "assistant", content: null, tool_calls: [{
      id: next[0], type: "function", function: { name: "read_artifact", arguments: JSON.stringify({ artifact_id: next[1], offset: next[2] }) },
    }] } : { role: "assistant", content: "Read authorized files." };
    modelReply(response, body, message, { id: randomUUID(), model: "upload-fixture" });
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  t.after(() => new Promise((resolve) => model.close(resolve)));
  const workerToken = "hyperbot-upload-worker-fixture";
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL_ACCEPTS_IMAGES: "1",
    HYPERBOT_MODEL: "upload-fixture", HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, HYPERBOT_MODEL_KEY: "fixture",
  }, "Hyperbot worker listening at ");
  const token = "hyperbot-upload-owner-fixture";
  const { address: base } = await start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_API_TOKEN: token, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: worker.address,
    HYPERBOT_DB: ":memory:", HYPERBOT_PORT: "0", HYPERBOT_PROFILE: await writeProfile(folder, [extension]),
  }, "Hyperbot API listening at ");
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
  file = await admin.uploadArtifact("document.sample", new Blob(["Document page|Second page"]), "document");
  detached = await admin.uploadArtifact("detached.sample", new Blob(["Unattached secret|Other data"]), "detached");
  assert.equal(file.mediaType, "application/octet-stream");
  assert.equal((await admin.previewArtifact(note.id)).text, "Attachment contents for the model.");
  const { message, runs: [run] } = await admin.postMessage(conversation.id, {
    input: "Read these files", artifactIds: [image.id, note.id, file.id],
  }, "chat");
  assert.deepEqual(new Set(message.artifacts.map(({ id }) => id)), new Set([image.id, note.id, file.id]));
  const result = await admin.waitForRun(run.id, undefined, AbortSignal.timeout(10_000));
  assert.equal(result.output, "Read authorized files.", worker.diagnostics());
  assert(requests.some(({ messages }) => messages.some(({ role, content }) => role === "user" && Array.isArray(content)
    && content.some((part) => part.image_url?.url === `data:image/png;base64,${png}`))));
  assert(!JSON.stringify(requests.at(-1).messages).includes(`data:image/png;base64,${png}`));
  assert(JSON.stringify(requests.at(-1).messages).includes("Attachment contents for the model."));
  assert(JSON.stringify(requests.at(-1).messages).includes("Second page"));
  assert(!JSON.stringify(requests.at(-1).messages).includes("Unattached secret"));
  assert.equal(await readFile(reads, "utf8"), `${file.id}:0\n${file.id}:13\n`);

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


test("a large image tool result survives a cold PersistentAgent restart", { timeout: 40_000 }, async (t) => {
  const python = process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python";
  const side = 1650;
  const image = rgbPng(side, side, randomBytes(side * side * 3));
  const dataUrl = `data:image/png;base64,${image.toString("base64")}`;
  assert(image.length > 7 * 1024 * 1024 && image.length <= maxUploadBytes);
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-image-restart-"));
  const database = join(folder, "state.sqlite");
  t.after(() => rm(folder, { recursive: true, force: true }));
  const requests = [];
  let upload;
  const model = createServer(async (request, response) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    requests.push(body.messages);
    const observed = (id) => body.messages.some((message) => message.role === "tool" && message.tool_call_id === id);
    const call = (id, name, args) => ({ role: "assistant", content: null, tool_calls: [
      { id, type: "function", function: { name, arguments: JSON.stringify(args) } },
    ] });
    const message = !observed("open-photo") ? call("open-photo", "read_artifact", { artifact_id: upload.id })
      : !observed("ask-display") ? call("ask-display", "ask_user", { question: "Continue?", options: ["Yes", "No"] })
      : { role: "assistant", content: "Image reviewed." };
    modelReply(response, body, message, { id: randomUUID(), model: "restart-fixture" });
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  t.after(() => new Promise((resolve) => model.close(resolve)));
  const workerToken = "image-restart-worker-fixture";
  const token = "image-restart-owner-fixture";
  async function launch() {
    const worker = await start(t, python, "packages/agent-core/worker/worker.py", {
      HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL_ACCEPTS_IMAGES: "1",
      HYPERBOT_MODEL: "restart-fixture", HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, HYPERBOT_MODEL_KEY: "fixture",
    }, "Hyperbot worker listening at ");
    const server = await start(t, process.execPath, "apps/server/dist/main.js", {
      HYPERBOT_API_TOKEN: token, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: worker.address,
      HYPERBOT_DB: database, HYPERBOT_PORT: "0",
    }, "Hyperbot API listening at ");
    return { worker, server, client: new HyperbotClient(server.address, token) };
  }
  let { worker, server, client } = await launch();
  const bot = await client.createBot("Reader", "Read attachments.", { enabledTools: ["ask_user"] });
  const chat = await client.createConversation(bot.id);
  upload = await client.uploadArtifact("sample.png", new Blob([image]), "photo");
  const { runs: [run] } = await client.postMessage(chat.id, { input: "Read the image and ask whether to continue.", artifactIds: [upload.id] }, "image-review");
  let action;
  const deadline = AbortSignal.timeout(10_000);
  while (!(action = (await client.listActions(run.id))[0])) {
    const { state, error } = await client.getRun(run.id);
    assert(["running", "queued", "waiting_user"].includes(state), `${state}: ${error}; ${worker.diagnostics()}`);
    await sleep(40, undefined, { signal: deadline });
  }
  assert(requests[1].some(({ content }) => Array.isArray(content)
    && content.some((part) => part.image_url?.url === dataUrl)));
  const db = new DatabaseSync(database, { readOnly: true });
  t.after(() => db.close());
  const checkpoint = db.prepare("SELECT value FROM agent_windows WHERE run_id = ? AND key LIKE '%:state'").get(run.id).value;
  assert(checkpoint.includes("hyperbot-tool-image:"));
  assert(checkpoint.length < 100_000);
  assert.equal(db.prepare("SELECT count(*) AS total FROM tool_result_images").get().total, 1);
  await stop(server.child);
  await stop(worker.child);
  ({ worker, server, client } = await launch());
  await client.resolveAction(action.id, { decision: "answer", text: "Yes" });
  const result = await client.waitForRun(run.id, undefined, AbortSignal.timeout(10_000));
  assert.equal(result.output, "Image reviewed.", worker.diagnostics());
  assert.equal(requests.length, 3);
  assert(!JSON.stringify(requests.at(-1)).includes("data:image/"), "the model already saw those pixels before the pause");
  assert.equal(db.prepare("SELECT count(*) AS total FROM tool_result_images").get().total, 0);
});

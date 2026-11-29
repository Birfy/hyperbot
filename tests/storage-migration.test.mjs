import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { writeProfile } from "./support/profiles.mjs";
import { localAdmin } from "../packages/persistence/dist/access.js";
import { restoreMarkerName } from "../packages/persistence/dist/data-directory.js";
import { Store } from "../packages/persistence/dist/store.js";
import { FileArtifactStore } from "../packages/persistence/dist/artifacts.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { modelReply } from "./support/openai.mjs";
import { start, stop } from "./support/process.mjs";

const runFile = promisify(execFile);
const extension = fileURLToPath(new URL("./support/storage-extension.mjs", import.meta.url));
const token = "portable-test-api-owner-token";
const workerToken = "portable-test-worker-token";

test("move a live data set from native storage to extensions and restore it back with stable memory and artifact identifiers",
  { timeout: 45_000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "hyperbot-portable-"));
    let host;
    t.after(async () => {
      if (host) await stop(host.child);
      await rm(root, { recursive: true, force: true });
    });
    const source = join(root, "source", "old.sqlite");
    const target = join(root, "extension", "state.sqlite");
    const roundTrip = join(root, "native-again", "state.sqlite");
    const first = join(root, "native-backup");
    const second = join(root, "extension-backup");
    await mkdir(dirname(source));

    const store = new Store(source);
    const bot = store.createBot("Briefing", "Write the briefing.");
    const group = store.groups.create("Previous results", localAdmin.userId);
    store.groups.addMember(group.id, "bot", bot.id);
    const previous = store.postGroup(group.id, "Previous input", [bot.id], null, "old-run-key", localAdmin).dispatch;
    const previousRun = store.claim();
    store.finish(previousRun.id, "succeeded", "Previous result", null);
    store.releaseRunLease(previousRun);
    const oldBytes = Buffer.from([0, 18, 127, 128, 255]);
    const fileId = randomUUID();
    new FileArtifactStore(join(dirname(source), "artifacts")).put(fileId, oldBytes);
    store.tools.registerArtifact({ id: fileId, runId: previousRun.id, name: "source.dat", mediaType: "application/octet-stream",
      size: oldBytes.length, published: false, createdAt: new Date().toISOString() });
    assert.equal(store.publishArtifact(fileId, localAdmin).published, true);
    const memory = store.addMemory(bot.id, "Use this portable briefing format.", { tags: ["format"], visibility: "shared", pinned: true });
    const edited = store.updateMemory(bot.id, memory.id, { text: "Use the revised portable briefing format.", expectedVersion: 1 }, {
      kind: "manual", userId: localAdmin.userId, runId: null, actionId: null,
    });
    const removed = store.addMemory(bot.id, "This expired preference must remain deleted.", { visibility: "shared" });
    assert.equal(store.deleteMemory(bot.id, removed.id), true);
    const memoryHistory = store.memoryHistory(bot.id, memory.id);
    const deletedHistory = store.memoryHistory(bot.id, removed.id);
    store.close();

    const cli = async (database, command, bundle, adapter = "", extra = {}) => runFile(process.execPath,
      ["apps/server/dist/backup-cli.js", command, bundle], {
        env: { ...process.env, HYPERBOT_DB: database, HYPERBOT_DESKTOP_IMAGE: "",
          HYPERBOT_PROFILE: await writeProfile(root, [adapter].filter(Boolean)), ...extra },
        timeout: 9_000,
      });
    const workerEnv = {};
    const launch = async (database, adapter = "", extra = {}) => start(t, process.execPath, "apps/server/dist/main.js", {
      HYPERBOT_API_TOKEN: token, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_PORT: "0",
      HYPERBOT_DB: database, HYPERBOT_DESKTOP_IMAGE: "",
      HYPERBOT_PROFILE: await writeProfile(root, [adapter].filter(Boolean)),
      HYPERBOT_PERSISTENT_AGENT: "1", ...workerEnv, ...extra,
    }, "Hyperbot API listening at ");

    const requests = [];
    const model = createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      const input = body.messages.findLast(({ role }) => role === "user").content;
      requests.push(input);
      const worked = body.messages.some(({ role }) => role === "tool");
      const message = input.includes("Recall my latest briefing format") ? { role: "assistant", content: "Format recalled." }
        : worked ? { role: "assistant", content: "File delivered." } : { role: "assistant", content: null, tool_calls: [{
          id: "save-file", type: "function", function: { name: "save_text_artifact",
            arguments: JSON.stringify({ name: "new.md", text: "# New from the extension", format: "markdown" }) },
        }] };
      modelReply(response, body, message, { id: `portable-${requests.length}`, model: "portable-fixture" });
    });
    await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => model.close(resolve)));
    const launchWorker = () => start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
      HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, HYPERBOT_MODEL: "portable-fixture",
      HYPERBOT_MODEL_KEY: "loopback", HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0",
    }, "Hyperbot worker listening at ");
    let worker = await launchWorker();
    workerEnv.HYPERBOT_WORKER_URL = worker.address;
    await assert.rejects(launch(source, extension), /does not match the database/);
    host = await launch(source);
    const before = new HyperbotClient(host.address, token);
    await before.setBotTool(bot.id, "save_text_artifact", true);
    const conversation = await before.createConversation(bot.id);
    const run = await before.sendMessage(conversation.id, "Create a briefing artifact.", randomUUID());
    const signal = AbortSignal.timeout(10_000);
    let action;
    while (!(action = (await before.listActions(run.id))[0])) {
      const status = await before.getRun(run.id);
      assert.ok(["queued", "running", "waiting_user"].includes(status.state), status.error);
      await sleep(25, undefined, { signal });
    }
    assert(requests[0].includes(edited.text));
    await stop(host.child);
    await stop(worker.child);
    const legacy = new DatabaseSync(source);
    try { legacy.exec("DROP TABLE artifact_digests; PRAGMA user_version = 43"); }
    finally { legacy.close(); }
    await cli(source, "create", first);
    await assert.rejects(cli(target, "restore", first, extension, { HYPERBOT_TEST_STOP_IMPORT: "1" }),
      { stderr: /Injected failure after artifact import/ });
    await assert.rejects(launch(target, extension), /restore is unfinished/);
    await assert.rejects(cli(target, "restore", first), { stderr: /original backup, database path and storage configuration/ });
    await assert.rejects(cli(target, "restore", first, extension, { HYPERBOT_TEST_STORAGE_VERSION: "2" }),
      { stderr: /original backup, database path and storage configuration/ });
    const memoryFile = join(dirname(target), "records.json");
    const priorImport = await readFile(memoryFile, "utf8");
    const otherRecords = JSON.parse(priorImport);
    otherRecords[0].text = "A conflicting target record.";
    await writeFile(memoryFile, JSON.stringify(otherRecords));
    await assert.rejects(cli(target, "restore", first, extension), { stderr: /Target memory storage already holds different records/ });
    assert.deepEqual(JSON.parse(await readFile(memoryFile, "utf8")), otherRecords);
    await writeFile(memoryFile, priorImport);
    const marker = join(dirname(target), restoreMarkerName);
    const interruptedRestore = JSON.parse(await readFile(marker, "utf8"));
    assert.equal(JSON.parse((await cli(target, "restore", first, extension)).stdout).artifacts, 1);
    interruptedRestore.databaseSha256 = createHash("sha256").update(await readFile(target)).digest("hex");
    await writeFile(marker, JSON.stringify(interruptedRestore), { flag: "wx" });
    const storedContent = join(dirname(target), "encoded-files", `${fileId}.b64`);
    const storedBytes = await readFile(storedContent);
    await writeFile(storedContent, Buffer.alloc(oldBytes.length).toString("base64"));
    await assert.rejects(cli(target, "restore", first, extension), { stderr: /Restored artifact checksum mismatch/ });
    await assert.rejects(launch(target, extension), /restore is unfinished/);
    await writeFile(storedContent, storedBytes);
    const missingDeletion = JSON.parse(priorImport).filter(({ id }) => id !== removed.id);
    await writeFile(memoryFile, JSON.stringify(missingDeletion));
    await assert.rejects(cli(target, "restore", first, extension), { stderr: /Restored memory state differs from the backup/ });
    assert.deepEqual(JSON.parse(await readFile(marker, "utf8")), interruptedRestore);
    assert.deepEqual(JSON.parse(await readFile(memoryFile, "utf8")), missingDeletion);
    await assert.rejects(launch(target, extension), /restore is unfinished/);
    await writeFile(memoryFile, priorImport);
    assert.equal(JSON.parse((await cli(target, "restore", first, extension)).stdout).artifacts, 1);
    await assert.rejects(readFile(marker), { code: "ENOENT" });
    await assert.rejects(launch(target), /does not match the database/);
    const db = new DatabaseSync(target, { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT count(*) AS total FROM memories").get().total, 0);
      assert.equal(db.prepare("SELECT count(*) AS total FROM storage_bindings").get().total, 2);
      assert.equal(db.prepare("SELECT sha256 FROM artifact_digests WHERE artifact_id = ?").get(fileId).sha256,
        createHash("sha256").update(oldBytes).digest("hex"));
    } finally { db.close(); }
    assert.deepEqual(Buffer.from(await readFile(join(dirname(target), "encoded-files", `${fileId}.b64`), "utf8"), "base64"), oldBytes);

    worker = await launchWorker();
    workerEnv.HYPERBOT_WORKER_URL = worker.address;
    host = await launch(target, extension);
    const switched = new HyperbotClient(host.address, token);
    assert.deepEqual(await switched.listMemories(bot.id), [edited]);
    assert.deepEqual(await switched.memoryHistory(bot.id, memory.id), memoryHistory);
    assert.deepEqual(await switched.memoryHistory(bot.id, removed.id), deletedHistory);
    await assert.rejects(switched.updateMemory(bot.id, removed.id, { text: "Restore deleted state" }), { status: 404 });
    await assert.rejects(switched.updateMemory(bot.id, memory.id, { expectedVersion: 1, text: "Stale edit" }), { status: 409 });
    await assert.rejects(switched.deleteMemory(bot.id, memory.id, 1), { status: 409, code: "memory_version_conflict" });
    assert.deepEqual(await switched.listMemories(bot.id), [edited]);
    const replay = await switched.postGroupMessage(group.id, { input: "Previous input", mentionedBotIds: [bot.id] }, "old-run-key");
    assert.equal(replay.message.id, previous.message.id);
    assert.equal(replay.runs[0].id, previousRun.id);
    assert.equal((await switched.listGroupArtifacts(group.id))[0].id, fileId);
    assert.deepEqual(Buffer.from(await (await switched.downloadArtifact(fileId)).arrayBuffer()), oldBytes);
    await writeFile(storedContent, Buffer.alloc(oldBytes.length).toString("base64"));
    try {
      await assert.rejects(switched.downloadArtifact(fileId), { status: 404, code: "artifact_content_unavailable" });
    } finally {
      await writeFile(storedContent, storedBytes);
    }

    assert.deepEqual(await switched.listActions(run.id), [action]);
    await switched.resolveAction(action.id, { decision: "approve" });
    assert.equal((await switched.waitForRun(run.id, undefined, AbortSignal.timeout(8_000))).output, "File delivered.");
    const revised = await switched.updateMemory(bot.id, memory.id, { expectedVersion: 2, text: "Use the newest portable briefing format." });
    const recall = await switched.createRun(bot.id, "Recall my latest briefing format", randomUUID());
    assert.equal((await switched.waitForRun(recall.id, undefined, AbortSignal.timeout(8_000))).output, "Format recalled.");
    assert(requests.find((input) => input.includes("Recall my latest briefing format")).includes(revised.text));
    const [created] = await switched.listArtifacts(run.id);
    assert.equal(await (await switched.downloadArtifact(created.id)).text(), "# New from the extension");
    assert.equal(JSON.parse(await readFile(memoryFile, "utf8"))[0].version, 3);
    await stop(host.child);

    await assert.rejects(cli(target, "create", second), { stderr: /does not match the database/ });
    assert.equal(JSON.parse((await cli(target, "create", second, extension)).stdout).artifacts, 2);
    assert.equal(JSON.parse((await cli(target, "verify", second)).stdout).artifacts, 2);
    for (const mode of ["memory", "artifacts"]) {
      const alternate = join(root, `only-${mode}`, "state.sqlite");
      const settings = { HYPERBOT_TEST_STORAGE_MODE: mode };
      await cli(alternate, "restore", second, extension, settings);
      host = await launch(alternate, extension, settings);
      const client = new HyperbotClient(host.address, token);
      assert.deepEqual(await client.listMemories(bot.id), [revised]);
      assert.equal(await (await client.downloadArtifact(created.id)).text(), "# New from the extension");
      await stop(host.child);
      if (mode === "memory") {
        host = await launch(alternate, "", { HYPERBOT_PROFILE: await writeProfile(root, [], ["bot-memory"]) });
        const withoutMemory = new HyperbotClient(host.address, token);
        await assert.rejects(withoutMemory.listMemories(bot.id), { status: 503, code: "capability_unavailable" });
        assert.equal(await (await withoutMemory.downloadArtifact(created.id)).text(), "# New from the extension");
        await stop(host.child);
        await assert.rejects(launch(alternate), /does not match the database/);
      }
    }
    await cli(roundTrip, "restore", second);
    host = await launch(roundTrip);
    const restored = new HyperbotClient(host.address, token);
    assert.deepEqual(await restored.listMemories(bot.id), [revised]);
    assert.deepEqual(await restored.memoryHistory(bot.id, removed.id), deletedHistory);
    assert.equal((await restored.getRun(previousRun.id)).output, "Previous result");
    assert.equal(await (await restored.downloadArtifact(created.id)).text(), "# New from the extension");
    assert.deepEqual(Buffer.from(await (await restored.downloadArtifact(fileId)).arrayBuffer()), oldBytes);
  });

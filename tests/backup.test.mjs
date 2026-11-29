import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { writeProfile } from "./support/profiles.mjs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { localAdmin } from "../packages/persistence/dist/access.js";
import { restoreMarkerName } from "../packages/persistence/dist/data-directory.js";
import { Store } from "../packages/persistence/dist/store.js";
import { FileArtifactStore } from "../packages/persistence/dist/artifacts.js";
import { payloadDigest } from "../packages/persistence/dist/webhooks.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { start, stop } from "./support/process.mjs";

const runFile = promisify(execFile);
const ownerKey = "backup-fixture-owner-token";
const workerKey = "backup-fixture-worker-token";

test("offline backup and restore preserve run, memory, artifact bytes and accepted Webhook identity", { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hyperbot-backup-"));
  let host;
  t.after(async () => {
    if (host) await stop(host.child);
    await rm(root, { recursive: true, force: true });
  });
  const original = join(root, "original", "active.sqlite");
  const target = join(root, "recovery", "restored.sqlite");
  const bundle = join(root, "snapshot");
  await mkdir(dirname(original), { mode: 0o700 });
  const source = new Store(original);
  const bot = source.createBot("Archive", "Return the saved result.");
  const computer = source.computer(bot.id);
  source.addMemory(bot.id, "Preserve the format.");
  const webhook = source.webhooks.create({ name: "Test delivery", botId: bot.id, instruction: "Record the event" }, localAdmin);
  const artifactId = randomUUID();
  const legacyId = randomUUID();
  const bytes = Buffer.from([0, 32, 128, 255, 10]);
  const artifacts = new FileArtifactStore(join(dirname(original), "artifacts"));
  const body = "{}";
  const eventId = "previous-event";
  const queued = source.fireWebhook(source.webhooks.get(webhook.rule.id), eventId, payloadDigest(Buffer.from(body)), "Record the event");
  const run = source.claim();
  assert.equal(run.id, queued.runId);
  source.finish(run.id, "succeeded", "Previous result", null);
  source.releaseRunLease(run);
  artifacts.put(artifactId, bytes);
  source.tools.registerArtifact({ id: artifactId, runId: run.id, name: "binary.dat", size: bytes.byteLength,
    mediaType: "application/octet-stream", createdAt: new Date().toISOString(), published: false },
  createHash("sha256").update(bytes).digest("hex"));
  artifacts.put(legacyId, bytes);
  source.tools.registerArtifact({ id: legacyId, runId: run.id, name: "legacy.dat", size: bytes.byteLength,
    mediaType: "application/octet-stream", createdAt: new Date().toISOString(), published: false });
  source.close();

  const main = (database) => start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_API_TOKEN: ownerKey, HYPERBOT_WORKER_TOKEN: workerKey, HYPERBOT_PORT: "0",
    HYPERBOT_DB: database, HYPERBOT_DESKTOP_IMAGE: "", HYPERBOT_COMPOSIO_API_KEY: "", HYPERBOT_COMPOSIO_TOOLKITS: "",
  }, "Hyperbot API listening at ");
  const cli = (database, command) => runFile(process.execPath, ["apps/server/dist/backup-cli.js", command, bundle], {
    env: { ...process.env, HYPERBOT_DB: database, HYPERBOT_DESKTOP_IMAGE: "" }, timeout: 8_000,
  });

  host = await main(original);
  const originalClient = new HyperbotClient(host.address, ownerKey);
  await originalClient.updateBot(bot.id, { name: "Archive version from WAL" });
  await assert.rejects(cli(original, "create"), { stderr: /data directory is in use/ });
  await assert.rejects(readFile(join(bundle, "manifest.json")), { code: "ENOENT" });
  const exited = once(host.child, "exit");
  host.child.kill("SIGKILL");
  await exited;

  const replacement = Buffer.alloc(bytes.byteLength);
  artifacts.put(artifactId, replacement);
  await assert.rejects(cli(original, "create"), { stderr: /checksum differs from the saved version/ });
  await assert.rejects(readFile(join(bundle, "manifest.json")), { code: "ENOENT" });
  artifacts.put(artifactId, bytes);
  assert.deepEqual(JSON.parse((await cli(original, "create")).stdout), { command: "create", artifacts: 2, desktopProfiles: null });
  assert.deepEqual((await readdir(bundle)).sort(), ["artifacts", "hyperbot.sqlite", "manifest.json"]);
  assert.deepEqual(JSON.parse((await cli(original, "verify")).stdout), { command: "verify", artifacts: 2, desktopProfiles: null });
  const extraJournal = join(bundle, "hyperbot.sqlite-wal");
  await writeFile(extraJournal, "");
  await assert.rejects(cli(original, "verify"), { stderr: /self-contained/ });
  await rm(extraJournal);
  const data = join(bundle, "artifacts", artifactId);
  await writeFile(data, Buffer.from([0, 32, 99, 255, 10]));
  await assert.rejects(cli(target, "restore"), { stderr: /checksum mismatch/ });
  const manifestPath = join(bundle, "manifest.json");
  const previousManifest = await readFile(manifestPath, "utf8");
  const mismatchedManifest = JSON.parse(previousManifest);
  mismatchedManifest.artifacts.find(({ id }) => id === artifactId).sha256 = createHash("sha256").update(await readFile(data)).digest("hex");
  await writeFile(manifestPath, JSON.stringify(mismatchedManifest));
  await assert.rejects(cli(target, "restore"), { stderr: /checksum differs from the saved version/ });
  await writeFile(manifestPath, previousManifest);
  await writeFile(data, bytes);
  await assert.rejects(readFile(target), { code: "ENOENT" });

  assert.deepEqual(JSON.parse((await cli(target, "restore")).stdout), { command: "restore", artifacts: 2, desktopProfiles: null });
  await assert.rejects(cli(target, "restore"), { stderr: /new database path/ });
  const marker = join(dirname(target), restoreMarkerName);
  const restoredContent = join(dirname(target), "artifacts", artifactId);
  const backup = createHash("sha256").update(await readFile(join(bundle, "manifest.json"))).digest("hex");
  const databaseSha256 = createHash("sha256").update(await readFile(target)).digest("hex");
  const interruptedRestore = JSON.stringify({ operation: randomUUID(), backup, databasePath: target, databaseSha256 });
  await writeFile(marker, interruptedRestore, { flag: "wx" });
  const corruptContent = Buffer.alloc(bytes.length);
  await writeFile(restoredContent, corruptContent);
  await assert.rejects(cli(target, "restore"), { stderr: /checksum mismatch/ });
  assert.equal(await readFile(marker, "utf8"), interruptedRestore);
  assert.deepEqual(await readFile(restoredContent), corruptContent);
  await assert.rejects(main(target), /restore is unfinished/);
  await writeFile(restoredContent, bytes);
  assert.equal(JSON.parse((await cli(target, "restore")).stdout).artifacts, 2);
  await assert.rejects(readFile(marker), { code: "ENOENT" });
  host = await main(target);
  const restored = new HyperbotClient(host.address, ownerKey);
  assert.equal((await restored.getBot(bot.id)).name, "Archive version from WAL");
  assert.equal((await restored.botComputer(bot.id)).id, computer.id);
  assert.deepEqual((await restored.listMemories(bot.id)).map(({ text }) => text), ["Preserve the format."]);
  assert.equal((await restored.getRun(run.id)).output, "Previous result");
  assert.deepEqual(Buffer.from(await (await restored.downloadArtifact(artifactId)).arrayBuffer()), bytes);
  assert.deepEqual(Buffer.from(await (await restored.downloadArtifact(legacyId)).arrayBuffer()), bytes);
  const restoredLegacy = join(dirname(target), "artifacts", legacyId);
  await writeFile(restoredLegacy, replacement);
  await assert.rejects(restored.downloadArtifact(legacyId), { status: 404, code: "artifact_content_unavailable" });
  await writeFile(restoredLegacy, bytes);
  assert.deepEqual(Buffer.from(await (await restored.downloadArtifact(legacyId)).arrayBuffer()), bytes);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", webhook.secret).update(`${timestamp}\n${eventId}\n${body}`).digest("hex");
  const receipt = await fetch(new URL(`/v1/hooks/${webhook.rule.id}`, host.address), {
    method: "POST", body, headers: { "content-type": "application/json", "x-hyperbot-event-id": eventId,
      "x-hyperbot-timestamp": timestamp, "x-hyperbot-signature": `v1=${signature}` },
  });
  assert.equal(receipt.status, 200);
  assert.deepEqual(await receipt.json(), { runId: run.id, duplicate: true });
});

test("CLI migrates two independent computer profiles between selectable archive adapters", { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hyperbot-desktop-adapter-"));
  let host;
  t.after(async () => {
    if (host) await stop(host.child);
    await rm(root, { recursive: true, force: true });
  });
  const original = join(root, "original", "active.sqlite");
  const target = join(root, "recovery", "restored.sqlite");
  const bundle = join(root, "snapshot");
  const sourceProfiles = join(root, "source-profiles");
  const targetProfiles = join(root, "target-profiles");
  const restoredProfile = (id) => join(targetProfiles, "computers", id, "profile.json");
  await mkdir(dirname(original), { mode: 0o700 });
  await mkdir(sourceProfiles, { mode: 0o700 });
  const source = new Store(original);
  const frame = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKz0AAAAASUVORK5CYII=";
  const computers = ["Atlas", "Scout"].map((name) => {
    const bot = source.createBot(name, "Operate the assigned desktop.");
    const { id, botId } = source.computer(bot.id);
    return { id, botId, data: { frame, file: `${name}'s report`, browserProfile: { cookie: `${name}-fixture-cookie` } } };
  });
  const dormant = source.createBot("Unopened", "Wait to be assigned.");
  source.close();
  for (const { id, data } of computers) await writeFile(join(sourceProfiles, `${id}.json`), JSON.stringify(data));

  const extension = fileURLToPath(new URL("./support/desktop-archive-extension.mjs", import.meta.url));
  const profile = await writeProfile(root, [extension]);
  const baseEnv = { HYPERBOT_DESKTOP_IMAGE: "unused-profile:image", HYPERBOT_DESKTOP_SOCKET: "",
    HYPERBOT_DOCKER_COMMAND: join(root, "no-docker"), HYPERBOT_COMPOSIO_API_KEY: "", HYPERBOT_COMPOSIO_TOOLKITS: "" };
  const sourceEnv = { ...baseEnv, HYPERBOT_DB: original, HYPERBOT_PROFILE: profile,
    HYPERBOT_TEST_PROFILE_DIRECTORY: sourceProfiles, HYPERBOT_TEST_PROFILE_ADAPTER: "source-profile-store" };
  const targetEnv = { ...baseEnv, HYPERBOT_DB: target, HYPERBOT_PROFILE: profile,
    HYPERBOT_TEST_PROFILE_DIRECTORY: targetProfiles, HYPERBOT_TEST_PROFILE_ADAPTER: "target-profile-store" };
  const cli = (command, env) => runFile(process.execPath, ["apps/server/dist/backup-cli.js", command, bundle], {
    env: { ...process.env, ...env }, timeout: 8_000,
  });
  assert.deepEqual(JSON.parse((await cli("create", sourceEnv)).stdout), { command: "create", artifacts: 0, desktopProfiles: 2 });
  const manifest = JSON.parse(await readFile(join(bundle, "manifest.json"), "utf8"));
  assert.equal(manifest.version, 2);
  assert.equal(manifest.desktopFormat, "fixture-desktop-json-v1");
  assert.deepEqual(manifest.desktops.map(({ id }) => id), computers.map(({ id }) => id).sort());
  assert.deepEqual(JSON.parse((await cli("verify", { ...baseEnv, HYPERBOT_PROFILE: join(root, "missing-profile.json") })).stdout),
    { command: "verify", artifacts: 0, desktopProfiles: 2 });

  await assert.rejects(cli("restore", { ...targetEnv, HYPERBOT_PROFILE: "application" }),
    { stderr: /cannot restore fixture-desktop-json-v1/ });
  const [done, pending] = manifest.desktops;
  await assert.rejects(cli("restore", { ...targetEnv, HYPERBOT_TEST_PROFILE_FAIL: pending.id }),
    { stderr: /Interrupted fixture profile restore/ });
  assert((await readFile(restoredProfile(done.id))).length > 0);
  await assert.rejects(readFile(restoredProfile(pending.id)), { code: "ENOENT" });
  await assert.rejects(readFile(target), { code: "ENOENT" });
  await assert.rejects(cli("restore", { ...targetEnv, HYPERBOT_TEST_PROFILE_VERSION: "2" }),
    { stderr: /original backup, database path and storage configuration including the desktop archive adapter/ });
  assert.deepEqual(JSON.parse((await cli("restore", targetEnv)).stdout), { command: "restore", artifacts: 0, desktopProfiles: 2 });

  host = await start(t, process.execPath, "apps/server/dist/main.js", { ...targetEnv,
    HYPERBOT_API_TOKEN: ownerKey, HYPERBOT_WORKER_TOKEN: workerKey, HYPERBOT_PORT: "0",
  }, "Hyperbot API listening at ");
  const client = new HyperbotClient(host.address, ownerKey);
  for (const { id, botId, data } of computers) {
    assert.equal((await client.wakeComputer(botId)).id, id);
    assert.equal(Buffer.from(await (await client.computerFrame(botId)).arrayBuffer()).toString("base64"), frame);
    assert.deepEqual(JSON.parse(await readFile(restoredProfile(id), "utf8")), data);
  }
  const unused = await client.botComputer(dormant.id);
  assert.equal(unused.state, "sleeping");
  await assert.rejects(readFile(restoredProfile(unused.id)), { code: "ENOENT" });
});

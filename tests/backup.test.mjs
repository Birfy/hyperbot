import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { localAdmin } from "../apps/server/dist/access.js";
import { Store } from "../apps/server/dist/store.js";
import { FileArtifactStore } from "../apps/server/dist/tools.js";
import { payloadDigest } from "../apps/server/dist/webhooks.js";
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

  assert.deepEqual(JSON.parse((await cli(original, "create")).stdout), { command: "create", artifacts: 1, desktopProfiles: null });
  assert.deepEqual((await readdir(bundle)).sort(), ["artifacts", "hyperbot.sqlite", "manifest.json"]);
  assert.deepEqual(JSON.parse((await cli(original, "verify")).stdout), { command: "verify", artifacts: 1, desktopProfiles: null });
  const extraJournal = join(bundle, "hyperbot.sqlite-wal");
  await writeFile(extraJournal, "");
  await assert.rejects(cli(original, "verify"), { stderr: /self-contained/ });
  await rm(extraJournal);
  const data = join(bundle, "artifacts", artifactId);
  await writeFile(data, Buffer.from([0, 32, 99, 255, 10]));
  await assert.rejects(cli(target, "restore"), { stderr: /checksum mismatch/ });
  await writeFile(data, bytes);
  await assert.rejects(readFile(target), { code: "ENOENT" });

  assert.deepEqual(JSON.parse((await cli(target, "restore")).stdout), { command: "restore", artifacts: 1, desktopProfiles: null });
  await assert.rejects(cli(target, "restore"), { stderr: /new database path/ });
  host = await main(target);
  const restored = new HyperbotClient(host.address, ownerKey);
  assert.equal((await restored.getBot(bot.id)).name, "Archive version from WAL");
  assert.equal((await restored.botComputer(bot.id)).id, computer.id);
  assert.deepEqual((await restored.listMemories(bot.id)).map(({ text }) => text), ["Preserve the format."]);
  assert.equal((await restored.getRun(run.id)).output, "Previous result");
  assert.deepEqual(Buffer.from(await (await restored.downloadArtifact(artifactId)).arrayBuffer()), bytes);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", webhook.secret).update(`${timestamp}\n${eventId}\n${body}`).digest("hex");
  const receipt = await fetch(new URL(`/v1/hooks/${webhook.rule.id}`, host.address), {
    method: "POST", body, headers: { "content-type": "application/json", "x-hyperbot-event-id": eventId,
      "x-hyperbot-timestamp": timestamp, "x-hyperbot-signature": `v1=${signature}` },
  });
  assert.equal(receipt.status, 200);
  assert.deepEqual(await receipt.json(), { runId: run.id, duplicate: true });
});

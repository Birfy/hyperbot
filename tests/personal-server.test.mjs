import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import test from "node:test";
import { Sqlite, migrateV1 } from "../packages/persistence/dist/database.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { modelReply } from "./support/openai.mjs";
import { start, stop } from "./support/process.mjs";

const exec = promisify(execFile);

async function workerPid(supervisor, entry = "packages/agent-core/worker/worker.py") {
  const { stdout } = await exec("ps", ["-axo", "pid=,ppid=,command="]);
  const worker = stdout.split("\n").map((line) => line.trim().split(/\s+/, 4))
    .find(([, parent, , file]) => Number(parent) === supervisor.pid && file === entry);
  return worker && Number(worker[0]);
}

async function waitFor(condition, timeout = 10_000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    if (await condition()) return;
    await sleep(100);
  }
  assert.fail("The managed process did not reach the expected state");
}

test("the personal launcher recovers its Worker and drains accepted runs before shutdown", { timeout: 80_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-personal-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const legacy = new Sqlite(join(directory, "hyperbot.sqlite"));
  try { migrateV1(legacy); } finally { legacy.close(); }
  const drainingInput = "Finish this answer during shutdown";
  let drainingModelStarted = false;
  const releaseDrainingModel = Promise.withResolvers();
  const model = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    if (body.messages.some(({ role, content }) => role === "user" && String(content).includes(drainingInput))) {
      drainingModelStarted = true;
      await releaseDrainingModel.promise;
      if (response.destroyed) return;
    }
    modelReply(response, body, { role: "assistant", content: "Personal fixture answered." }, {
      id: "personal-response", model: "personal-fixture", usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
    });
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    releaseDrainingModel.resolve();
    return new Promise((resolve) => model.close(resolve));
  });
  const pythonLauncher = join(directory, "python-launcher");
  const failedColdStart = join(directory, "failed-cold-start");
  const failedWorkerStart = join(directory, "failed-worker-start");
  const waitingWorkerStart = join(directory, "waiting-worker-start");
  const allowWorkerStart = join(directory, "allow-worker-start");
  await writeFile(pythonLauncher, `#!/bin/sh
set -eu
if [ "$HYPERBOT_WORKER_PORT" = 0 ]; then
  "$HYPERBOT_TEST_WORKER_PYTHON" -c '
import sqlite3
import sys

with sqlite3.connect(sys.argv[1]) as db:
    assert db.execute("PRAGMA user_version").fetchone()[0] > 1
    db.execute("SELECT kind FROM conversations LIMIT 0")
    assert db.execute("SELECT 1 FROM sqlite_schema WHERE name = ?", ("messages_manual_preview",)).fetchone()
' "$HYPERBOT_PERSONAL_DIR/hyperbot.sqlite"
  if [ ! -e "$HYPERBOT_PERSONAL_DIR/failed-cold-start" ]; then
    touch "$HYPERBOT_PERSONAL_DIR/failed-cold-start"
    exit 1
  fi
else
  if [ ! -e "$HYPERBOT_PERSONAL_DIR/failed-worker-start" ]; then
    touch "$HYPERBOT_PERSONAL_DIR/failed-worker-start"
    exit 1
  fi
  touch "$HYPERBOT_PERSONAL_DIR/waiting-worker-start"
  while [ ! -e "$HYPERBOT_PERSONAL_DIR/allow-worker-start" ]; do sleep 0.1; done
fi
exec "$HYPERBOT_TEST_WORKER_PYTHON" "$@"
`, { mode: 0o700 });
  const env = {
    HYPERBOT_PERSONAL_DIR: directory, HYPERBOT_PYTHON: pythonLauncher,
    HYPERBOT_TEST_WORKER_PYTHON: process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python",
    HYPERBOT_MODEL: "personal-fixture", HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`,
    HYPERBOT_MODEL_KEY: "loopback-fixture", HYPERBOT_API_URL: "", HYPERBOT_API_TOKEN: "", HYPERBOT_CHAT_CREDENTIAL: "",
    HYPERBOT_BOT_ID: "", HYPERBOT_PERSISTENT_AGENT: "1", HYPERBOT_DISABLED_FEATURES: "",
    HYPERBOT_COMPOSIO_TOOLKITS: "", HYPERBOT_COMPOSIO_API_KEY: "", HYPERBOT_SERVER_EXTENSION: "", HYPERBOT_SERVER_EXTENSIONS: "",
  };
  const startPersonal = () => start(t, process.execPath, "examples/personal-server.mjs", env, "Hyperbot personal Bot ready at ");
  const consoleMessage = async (message) => {
    const { stdout } = await exec(process.execPath, ["examples/personal-bot.mjs", message], { env: { ...process.env, ...env }, timeout: 15_000 });
    assert.equal(stdout.trim(), "Personal fixture answered.");
  };
  const sessionFile = join(directory, "session.json");
  const session = async () => JSON.parse(await readFile(sessionFile, "utf8"));
  const supervisor = await startPersonal();
  const first = await session();
  assert(existsSync(failedColdStart));
  const workerAddress = supervisor.diagnostics().match(/^Hyperbot worker listening at (http:\/\/127\.0\.0\.1:\d+)$/m)?.[1];
  assert(workerAddress);
  assert.equal(first.baseUrl, supervisor.address);
  assert.equal((await stat(sessionFile)).mode & 0o777, 0o600);
  const owner = new HyperbotClient(first.baseUrl, first.token);
  assert.deepEqual((await owner.listWorkspaceMembers()).map(({ id }) => id), ["local-owner"]);
  assert.deepEqual((await owner.listBots()).map(({ id }) => id), [first.botId]);
  assert.deepEqual((await owner.listBotTools(first.botId)).filter(({ enabled }) => enabled).map(({ name }) => name).sort(),
    ["ask_user", "propose_bot_memory", "save_text_artifact"]);
  assert.equal((await owner.conversation(first.conversationId)).kind, "private");
  assert.equal((await owner.health()).queue.limit, 1);
  assert(!(await owner.capabilities()).features.includes("group-chat"));
  await assert.rejects(exec(process.execPath, ["examples/personal-server.mjs"], { env: { ...process.env, ...env }, timeout: 10_000 }),
    { code: 1, stderr: /This personal Bot is already running/ });
  await consoleMessage("Before the Worker exits");

  const originalWorker = await workerPid(supervisor.child);
  assert(Number.isInteger(originalWorker));
  process.kill(originalWorker, "SIGKILL");
  await waitFor(() => existsSync(failedWorkerStart));
  const queued = await owner.sendMessage(first.conversationId, "Keep this task during the outage", randomUUID());
  assert.equal(queued.state, "queued");
  await writeFile(allowWorkerStart, "");
  await waitFor(async () => {
    const replacement = await workerPid(supervisor.child);
    return replacement && replacement !== originalWorker && (await owner.health()).status === "ready";
  }, 20_000);
  const completed = await owner.waitForRun(queued.id, undefined, AbortSignal.timeout(15_000));
  assert.equal(completed.output, "Personal fixture answered.");
  assert.equal((await session()).conversationId, first.conversationId);
  await consoleMessage("After the Worker recovers");

  const exit = once(supervisor.child, "exit");
  supervisor.child.kill("SIGKILL");
  await exit;
  const connectionClosed = async (address) => {
    try {
      const response = await fetch(address, { signal: AbortSignal.timeout(300) });
      await response.body?.cancel();
      return false;
    } catch (error) {
      return error.cause?.code === "ECONNREFUSED";
    }
  };
  await waitFor(async () => (await Promise.all([first.baseUrl, workerAddress].map(connectionClosed))).every(Boolean));
  const restarted = await startPersonal();
  const second = await session();
  assert.equal(second.botId, first.botId);
  assert.equal(second.conversationId, first.conversationId);
  assert(second.token !== first.token);
  await assert.rejects(new HyperbotClient(second.baseUrl, first.token).currentUser(), { status: 401 });
  await consoleMessage("After the launcher restarts");
  const restartedOwner = new HyperbotClient(second.baseUrl, second.token);
  const active = await restartedOwner.sendMessage(second.conversationId, drainingInput, randomUUID());
  await waitFor(() => drainingModelStarted);
  let cursor;
  for await (const event of restartedOwner.events(active.id, 0, AbortSignal.timeout(4_000))) {
    if (event.state === "running") { cursor = event.id; break; }
  }
  assert(Number.isSafeInteger(cursor));
  const deferred = await restartedOwner.createRun(second.botId, "Keep this task queued during shutdown", randomUUID());
  assert.equal(deferred.state, "queued");
  const stopped = once(restarted.child, "exit");
  restarted.child.kill("SIGTERM");
  try {
    await waitFor(async () => {
      const response = await fetch(new URL("/v1/health", second.baseUrl), {
        headers: { authorization: `Bearer ${second.token}` }, signal: AbortSignal.timeout(500),
      });
      const body = await response.json();
      return response.status === 503 && body.error === "server_shutting_down";
    }, 2_000);
    await assert.rejects(restartedOwner.createRun(second.botId, "Reject new work", randomUUID()),
      { status: 503, code: "server_shutting_down" });
    await sleep(3_400);
    assert.equal(restarted.child.exitCode, null, "The supervisor must wait for the pending model response");
  } finally { releaseDrainingModel.resolve(); }
  assert.deepEqual(await stopped, [0, null]);
  await assert.rejects(readFile(sessionFile), { code: "ENOENT" });

  const standaloneToken = "personal-test-standalone-owner";
  const standalone = await start(t, process.execPath, "apps/server/dist/main.js", {
    ...env, HYPERBOT_DB: join(directory, "hyperbot.sqlite"), HYPERBOT_PORT: "0", HYPERBOT_API_TOKEN: standaloneToken,
    HYPERBOT_WORKER_TOKEN: "personal-test-standalone-worker", HYPERBOT_WORKER_URL: "http://127.0.0.1:1",
  }, "Hyperbot API listening at ");
  const admin = new HyperbotClient(standalone.address, standaloneToken);
  assert((await admin.capabilities()).features.includes("group-chat"));
  const user = await admin.createUser("Second user");
  const application = await admin.createApplication("Shared chat", ["bots", "groups"]);
  const member = new HyperbotClient(standalone.address, await admin.issueAppCredential(application.id, user.id));
  const group = await admin.createGroup("Shared group");
  await admin.addGroupMember(group.id, "user", user.id);
  assert.equal((await member.conversation(group.id)).kind, "group");
  await assert.rejects(member.conversation(first.conversationId), { status: 404 });
  assert.equal((await admin.conversationMessages(first.conversationId)).length, 10);
  const final = await admin.getRun(active.id);
  assert.deepEqual([final.state, final.output], ["succeeded", "Personal fixture answered."]);
  const replay = await Array.fromAsync(admin.events(active.id, cursor, AbortSignal.timeout(4_000)));
  assert.deepEqual(replay.filter(({ type }) => type === "run.state_changed").map(({ state }) => state), ["succeeded"]);
  assert.equal((await admin.getRun(deferred.id)).state, "queued");
  await stop(standalone.child);

  await Promise.all([rm(allowWorkerStart), rm(waitingWorkerStart)]);
  const interrupted = await startPersonal();
  const runningWorker = await workerPid(interrupted.child);
  const runningServer = await workerPid(interrupted.child, "apps/server/dist/main.js");
  assert(Number.isInteger(runningWorker) && Number.isInteger(runningServer));
  process.kill(runningWorker, "SIGKILL");
  await waitFor(() => existsSync(waitingWorkerStart));
  process.kill(runningServer, "SIGKILL");
  await waitFor(() => interrupted.child.exitCode !== null, 8_000);
  assert.equal(interrupted.child.exitCode, 1);
  assert.match(interrupted.diagnostics(), /Hyperbot server exited/);
  await assert.rejects(readFile(sessionFile), { code: "ENOENT" });
});

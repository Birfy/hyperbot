import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { promisify } from "node:util";
import { seedLegacyDatabase } from "../support/legacy-db.mjs";
import { modelReply } from "../support/openai.mjs";
import { start, stop } from "../support/process.mjs";

const runCommand = promisify(execFile);

test("the previous SDK and the installed public SDK can use a packaged headless server", { timeout: 80_000 }, async (t) => {
  assert(process.env.HYPERBOT_HEADLESS_DIR && process.env.HYPERBOT_PREVIOUS_SDK && process.env.HYPERBOT_SDK_PACKS_DIR,
    "Provide the headless distribution, previous SDK entrypoint and current SDK tarballs");
  const candidate = await realpath(process.env.HYPERBOT_HEADLESS_DIR);
  const serverFile = join(candidate, "server", "dist", "main.js");
  const workerFile = join(candidate, "worker", "worker.py");
  const require = createRequire(serverFile);
  for (const name of ["@hyperbot/contracts", "@hyperbot/core", "fastify"]) {
    assert((await realpath(require.resolve(name))).startsWith(`${join(candidate, "server", "node_modules")}${sep}`), name);
  }
  for (const name of ["@hyperbot/chat", "@hyperbot/local-app", "@hyperbot/task-app", "playwright"]) {
    assert.throws(() => require.resolve(name), { code: "MODULE_NOT_FOUND" });
  }
  const previous = await realpath(process.env.HYPERBOT_PREVIOUS_SDK);
  const { HyperbotClient } = await import(pathToFileURL(previous).href);
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-release-"));
  const db = join(directory, "migrated.sqlite");
  let worker;
  let host;
  t.after(async () => {
    await Promise.all([host && stop(host.child), worker && stop(worker.child)]);
    await rm(directory, { recursive: true, force: true });
  });
  const packs = await realpath(process.env.HYPERBOT_SDK_PACKS_DIR);
  const tarballs = await readdir(packs);
  const [contracts, sdk] = ["contracts", "sdk"].map((name) => {
    const matches = tarballs.filter((file) => file.startsWith(`hyperbot-${name}-`) && file.endsWith(".tgz"));
    assert.equal(matches.length, 1, `Expected one tarball for @hyperbot/${name}`);
    return matches[0];
  });
  const consumer = join(directory, "consumer");
  await mkdir(consumer);
  await writeFile(join(consumer, "package.json"), '{"name":"hyperbot-sdk-consumer","private":true}');
  await writeFile(join(consumer, "pnpm-workspace.yaml"),
    `overrides:\n  "@hyperbot/sdk>@hyperbot/contracts": "file:./${contracts}"\n`);
  await Promise.all([contracts, sdk].map((file) => copyFile(join(packs, file), join(consumer, file))));
  await runCommand("pnpm", ["add", "--offline", "--ignore-scripts", `./${contracts}`, `./${sdk}`], {
    cwd: consumer, timeout: 15_000,
  });
  const consumerModules = `${join(await realpath(consumer), "node_modules")}${sep}`;
  const resolveInstalled = createRequire(join(consumer, "package.json")).resolve;
  const sdkFile = await realpath(resolveInstalled("@hyperbot/sdk"));
  assert(sdkFile.startsWith(consumerModules));
  assert((await realpath(resolveInstalled("@hyperbot/contracts/worker-protocol-v1.json"))).startsWith(consumerModules));
  await writeFile(join(consumer, "client.mts"), `
    import type { Run, Schedule, ScheduleSpec, WebhookRegistration, WebhookSpec } from "@hyperbot/contracts";
    import { HyperbotClient } from "@hyperbot/sdk";
    export const readRun = (url: string, token: string, id: string): Promise<Run> =>
      new HyperbotClient(url, token).getRun(id);
    export const createSchedule = (client: HyperbotClient, spec: ScheduleSpec): Promise<Schedule> =>
      client.createAutomation("schedule", spec);
    export const createWebhook = (client: HyperbotClient, spec: WebhookSpec): Promise<WebhookRegistration> =>
      client.createAutomation("webhook", spec);
  `);
  const tsc = fileURLToPath(new URL("../../node_modules/typescript/bin/tsc", import.meta.url));
  await runCommand(process.execPath, [tsc, "--strict", "--noEmit", "--module", "nodenext", "client.mts"], {
    cwd: consumer, timeout: 10_000,
  });
  const { HyperbotClient: InstalledClient } = await import(pathToFileURL(sdkFile).href);
  seedLegacyDatabase(db);

  let modelCalls = 0;
  const server = createServer(async (request, response) => {
    const parts = [];
    for await (const chunk of request) parts.push(chunk);
    const body = JSON.parse(Buffer.concat(parts));
    const hasFile = body.messages.some(({ role, tool_call_id }) => role === "tool" && tool_call_id === "release-file");
    const message = hasFile ? { role: "assistant", content: "Headless result delivered." }
      : { role: "assistant", content: null, tool_calls: [{ id: "release-file", type: "function", function: {
        name: "save_text_artifact", arguments: JSON.stringify({ name: "candidate.md", text: "# Compatible release\n", format: "markdown" }),
      } }] };
    modelReply(response, body, message, { id: `release-${++modelCalls}`, model: "headless-fixture" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = randomBytes(32).toString("hex");
  const workerToken = randomBytes(32).toString("hex");
  const options = { cwd: directory };
  const hostEnv = {
    HYPERBOT_API_TOKEN: token, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_PORT: "0",
    HYPERBOT_DISABLED_FEATURES: "", HYPERBOT_COMPOSIO_API_KEY: "", HYPERBOT_COMPOSIO_TOOLKITS: "",
    HYPERBOT_DESKTOP_IMAGE: "", HYPERBOT_PERSISTENT_AGENT: undefined,
  };
  await runCommand(process.execPath, [serverFile, "--migrate-only"], {
    ...options, env: { ...process.env, ...hostEnv, HYPERBOT_DB: db, HYPERBOT_WORKER_URL: "http://127.0.0.1:8702" },
    timeout: 8_000,
  });
  const migrated = new DatabaseSync(db, { readOnly: true });
  try {
    assert.equal(migrated.prepare("SELECT kind FROM conversations WHERE id = ?").get("legacy-private").kind, "private");
    assert.equal(migrated.prepare("SELECT output FROM runs WHERE id = ?").get("legacy-run").output, "old answer");
  } finally { migrated.close(); }

  worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? fileURLToPath(new URL("../../.venv/bin/python", import.meta.url)), workerFile, {
    HYPERBOT_MODEL: "headless-fixture", HYPERBOT_MODEL_KEY: "loopback-fixture", HYPERBOT_WORKER_TOKEN: workerToken,
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${server.address().port}/v1`, HYPERBOT_WORKER_PORT: "0", PYTHONDONTWRITEBYTECODE: "1",
  }, "Hyperbot worker listening at ", options);
  const startHost = (database = db) => start(t, process.execPath, serverFile, {
    ...hostEnv, HYPERBOT_DB: database, HYPERBOT_WORKER_URL: worker.address,
  }, "Hyperbot API listening at ", options);
  host = await startHost();
  let client = new HyperbotClient(host.address, token);
  assert.equal((await client.getRun("legacy-run")).output, "old answer");
  assert.deepEqual((await client.listConversations("legacy-bot")).map(({ id }) => id), ["legacy-private"]);
  const duplicateLegacy = await client.sendMessage("legacy-private", "hello", "old-key");
  assert.equal(duplicateLegacy.id, "legacy-run");
  const legacyCreated = await client.createConversation("legacy-bot");
  assert.notEqual((await client.createConversation("legacy-bot")).id, legacyCreated.id);
  const creationKey = randomUUID();
  let installed = new InstalledClient(host.address, token);
  const created = await installed.createConversation("legacy-bot", creationKey);
  assert.notEqual(created.id, legacyCreated.id);
  const year = new Date().getUTCFullYear() + 1;
  const schedule = await installed.createAutomation("schedule", {
    name: "Headless schedule", botId: "legacy-bot", conversationId: created.id, instruction: "Summarize the notes.",
    timeZone: "UTC", cadence: "once", startAtLocal: `${year}-01-15T09:00`,
  });
  assert.equal((await client.listSchedules()).find(({ id }) => id === schedule.id)?.conversationId, created.id);
  const computer = await client.botComputer("legacy-bot");
  await client.setBotTool("legacy-bot", "save_text_artifact", true);
  const key = randomUUID();
  const candidateTask = "Save a headless candidate file using the old note";
  const submitted = await client.sendMessage("legacy-private", candidateTask, key);
  let approval;
  const deadline = AbortSignal.timeout(10_000);
  while (!(approval = (await client.listActions(submitted.id))[0])) await sleep(30, undefined, { signal: deadline });
  assert.equal(approval.toolName, "save_text_artifact");
  await client.resolveAction(approval.id, { decision: "approve" });
  const final = await client.waitForRun(submitted.id, undefined, AbortSignal.timeout(10_000));
  assert.equal(final.output, "Headless result delivered.", worker.diagnostics());
  const memoryRecall = { strategy: { id: "keyword", version: "1" }, selectedCount: 1 };
  assert.deepEqual((await client.runContext(final.id)).memoryRecall, memoryRecall);
  const events = await Array.fromAsync(client.events(final.id));
  assert.equal(events.at(-1).state, "succeeded");
  assert.deepEqual(await Array.fromAsync(client.events(final.id, events.at(-2).id)), [events.at(-1)]);
  const [artifact] = await client.listArtifacts(final.id);
  assert.equal(await (await client.downloadArtifact(artifact.id)).text(), "# Compatible release\n");

  await stop(host.child);
  host = await startHost();
  client = new HyperbotClient(host.address, token);
  assert.deepEqual(await client.botComputer("legacy-bot"), computer);
  assert.equal((await client.sendMessage("legacy-private", candidateTask, key)).id, final.id);
  assert.deepEqual(await client.listArtifacts(final.id), [artifact]);
  assert.equal(modelCalls, 2);

  await stop(host.child);
  const bundle = join(directory, "backup");
  const restoredDb = join(directory, "restored", "hyperbot.sqlite");
  const backupCli = join(candidate, "server", "dist", "backup-cli.js");
  for (const [command, database] of [["create", db], ["verify", db], ["restore", restoredDb]]) {
    const { stdout } = await runCommand(process.execPath, [backupCli, command, bundle], {
      cwd: directory, env: { ...process.env, HYPERBOT_DB: database, HYPERBOT_DESKTOP_IMAGE: "" },
      timeout: 8_000,
    });
    assert.deepEqual(JSON.parse(stdout), { command, artifacts: 1, desktopProfiles: null });
  }
  host = await startHost(restoredDb);
  client = new HyperbotClient(host.address, token);
  assert.deepEqual(await client.botComputer("legacy-bot"), computer);
  assert.equal((await client.getRun(final.id)).output, final.output);
  assert.equal(await (await client.downloadArtifact(artifact.id)).text(), "# Compatible release\n");
  assert.equal((await client.sendMessage("legacy-private", candidateTask, key)).id, final.id);
  installed = new InstalledClient(host.address, token);
  assert.equal((await installed.capabilities()).apiVersion, 1);
  assert.equal((await installed.getRun(final.id)).output, final.output);
  assert.deepEqual((await installed.runContext(final.id)).memoryRecall, memoryRecall);
  const replayedEvents = [];
  for await (const event of installed.runEvents({ runId: final.id }, events[0].id, AbortSignal.timeout(5_000))) {
    replayedEvents.push(event);
    if (event.id === events.at(-1).id) break;
  }
  assert.deepEqual(replayedEvents, events.slice(1));
  assert.equal(await (await installed.downloadArtifact(artifact.id)).text(), "# Compatible release\n");
  assert.deepEqual(await installed.createConversation("legacy-bot", creationKey), created);
  assert.equal((await installed.listConversations("legacy-bot")).length, 4);
  assert.equal(modelCalls, 2);
});

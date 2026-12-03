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
import { writeProfile } from "../support/profiles.mjs";
import { promisify } from "node:util";
import { seedLegacyDatabase } from "../support/legacy-db.mjs";
import { bulletinUri, mcpFixture } from "../support/mcp.mjs";
import { pdfWithText } from "../support/attachment-reader.mjs";
import { modelReply } from "../support/openai.mjs";
import { start, stop } from "../support/process.mjs";

const runCommand = promisify(execFile);

test("previous and installed SDKs and independently built extensions work with the packaged headless server", { timeout: 80_000 }, async (t) => {
  assert(process.env.HYPERBOT_HEADLESS_DIR && process.env.HYPERBOT_PREVIOUS_SDK && process.env.HYPERBOT_SDK_PACKS_DIR,
    "Provide the headless distribution, previous SDK entrypoint and current SDK and core tarballs");
  const candidate = await realpath(process.env.HYPERBOT_HEADLESS_DIR);
  const serverFile = join(candidate, "server", "dist", "main.js");
  const workerFile = join(candidate, "worker", "worker.py");
  const require = createRequire(serverFile);
  const installedModules = `${join(candidate, "server", "node_modules")}${sep}`;
  const platformFile = require.resolve("@hyperbot/platform");
  const requirePlatform = createRequire(platformFile);
  assert((await realpath(platformFile)).startsWith(installedModules));
  assert((await realpath(require.resolve("@hyperbot/http"))).startsWith(installedModules));
  const requireAgent = createRequire(requirePlatform.resolve("@hyperbot/agent-core"));
  assert((await realpath(requireAgent.resolve("@hyperbot/contracts"))).startsWith(installedModules));
  for (const name of ["@hyperbot/core", "@hyperbot/runtime", "@hyperbot/events", "@hyperbot/agent-core", "@hyperbot/automation",
    "@hyperbot/computer-protocol", "@hyperbot/computer/remote", "@hyperbot/composio", "@hyperbot/persistence", "@hyperbot/execution", "@hyperbot/sandbox"]) {
    assert((await realpath(requirePlatform.resolve(name))).startsWith(installedModules), name);
  }
  const requireHttp = createRequire(require.resolve("@hyperbot/http"));
  assert((await realpath(requireHttp.resolve("fastify"))).startsWith(`${join(candidate, "server", "node_modules")}${sep}`));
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
  const [contracts, sdk, core, runtime, eventPack, automation, skills, hooks, mcp, steering, usage] = ["contracts", "sdk", "core", "runtime", "events", "automation", "skills", "hooks", "mcp", "steering", "usage"].map((name) => {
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
    import type { ConversationRunSnapshot, Run, Schedule, ScheduleSpec, WebhookCreation, WebhookRegistration, WebhookSpec } from "@hyperbot/contracts";
    import { HyperbotClient } from "@hyperbot/sdk";
    export const readRun = (url: string, token: string, id: string): Promise<Run> =>
      new HyperbotClient(url, token).getRun(id);
    export const readConversationRuns = (client: HyperbotClient, id: string): Promise<ConversationRunSnapshot> =>
      client.conversationRunSnapshot(id);
    export const createSchedule = (client: HyperbotClient, spec: ScheduleSpec): Promise<Schedule> =>
      client.createAutomation("schedule", spec);
    export const createWebhook = (client: HyperbotClient, spec: WebhookSpec): Promise<WebhookRegistration> =>
      client.createAutomation("webhook", spec);
    export const createRetryableWebhook = (client: HyperbotClient, spec: WebhookSpec, key: string): Promise<WebhookCreation> =>
      client.createAutomation("webhook", spec, key);
  `);
  const tsc = fileURLToPath(new URL("../../node_modules/typescript/bin/tsc", import.meta.url));
  await runCommand(process.execPath, [tsc, "--strict", "--noEmit", "--module", "nodenext", "client.mts"], {
    cwd: consumer, timeout: 10_000,
  });
  const { HyperbotClient: InstalledClient } = await import(pathToFileURL(sdkFile).href);

  const extensionDirectory = join(directory, "extension");
  await mkdir(extensionDirectory);
  await writeFile(join(extensionDirectory, "package.json"), '{"name":"hyperbot-external-extension","private":true}');
  await writeFile(join(extensionDirectory, "pnpm-workspace.yaml"),
    `overrides:\n  "@hyperbot/contracts": "file:./${contracts}"\n  "@hyperbot/runtime": "file:./${runtime}"\n  "@hyperbot/core": "file:./${core}"\n`);
  const pluginPacks = [contracts, core, runtime, eventPack, automation, skills, hooks, mcp, steering, usage];
  await Promise.all(pluginPacks.map((file) => copyFile(join(packs, file), join(extensionDirectory, file))));
  await runCommand("pnpm", ["add", "--offline", "--ignore-scripts", ...pluginPacks.map((file) => `./${file}`)], {
    cwd: extensionDirectory, timeout: 15_000,
  });
  const toolName = "read_release_status";
  const extensionReply = "The packaged extension is active.";
  await writeFile(join(extensionDirectory, "SKILL.md"),
    "---\nname: release-status\ndescription: Format a release status.\n---\nUse the configured release channel.");
  const mcpDirectory = join(directory, "mcp-fixture");
  await mkdir(mcpDirectory);
  const mcpPeer = await mcpFixture(mcpDirectory, { transport: "sse", withResource: true });
  t.after(() => new Promise((resolve) => mcpPeer.server.close(resolve)));
  const mcpUrl = `http://127.0.0.1:${mcpPeer.server.address().port}/sse`;
  await writeFile(join(extensionDirectory, "extension.mts"), `
    import { agentServices, automationServices, KeywordMemories, toolServices, type ServerExtensionV1 } from "@hyperbot/core";
    import { nativeWebhookIngress } from "@hyperbot/automation";
    import { nativeSkillsPlugin } from "@hyperbot/skills";
    import { nativeRunHooksPlugin } from "@hyperbot/hooks";
    import { mcpPlugin } from "@hyperbot/mcp";
    import { nativeSteeringPlugin } from "@hyperbot/steering";
    import { modelCapsPlugin } from "@hyperbot/usage";
    import { eventServices, type EventTopic } from "@hyperbot/events";
    import type { HyperbotPlugin } from "@hyperbot/runtime";
    class ReleaseMemories extends KeywordMemories {
      override readonly implementation = { id: "release-keyword", version: "2" };
    }
    const topics = new Set<string>();
    const plugins = [{ id: "bot-memory-recall", version: "2", provides: [agentServices.memoryRecall],
      activate(host) { host.provide(agentServices.memoryRecall, new ReleaseMemories()); } }, {
      id: "automation-webhook", version: "2", provides: [automationServices.webhookIngress],
      activate(host) { host.provide(automationServices.webhookIngress, nativeWebhookIngress); },
    }, {
      id: "release-events", version: "1", provides: [eventServices.transport],
      activate(host) { host.provide(eventServices.transport, {
        subscribe() { return () => {}; },
        notify(topic: EventTopic) { topics.add(topic); },
      }); },
    }, {
      id: "release-tool", version: "1", contributes: [toolServices.registered],
      activate(host) { host.contribute(toolServices.registered, {
        definitions: () => [{ name: ${JSON.stringify(toolName)}, version: "1", effect: "read",
          description: "Read the status of the installed candidate extension.",
          parameters: { type: "object", properties: {}, additionalProperties: false } }],
        async execute(_name, _input, { runId }) {
          const content = topics.has("run:" + runId) ? ${JSON.stringify(extensionReply)} : "Run was not published.";
          return { content };
        },
      }); },
    }, nativeSkillsPlugin([{
      name: "release-status", file: new URL("./SKILL.md", import.meta.url),
      grants: [{ botId: "legacy-bot", userId: "local-owner" }],
    }]), nativeRunHooksPlugin([{
      botId: "legacy-bot", userId: "local-owner", guidance: ["Packaged release hook is active."],
    }]), mcpPlugin([{ name: "release", transport: "sse", url: ${JSON.stringify(mcpUrl)}, authorization: "Bearer fixture-mcp", tools: [
      { name: "read", effect: "read", grants: [{ botId: "legacy-bot", userId: "local-owner" }] },
    ], resources: [{ name: "notes", uri: ${JSON.stringify(bulletinUri)}, grants: [{ botId: "legacy-bot", userId: "local-owner" }] }] }]),
      nativeSteeringPlugin([{ botId: "legacy-bot", userId: "local-owner" }]), modelCapsPlugin({ server: [{ period: "month", calls: 500 }] })] satisfies HyperbotPlugin[];
    export default { apiVersion: 1, id: "release-check", version: "1", plugins } satisfies ServerExtensionV1;
  `);
  await runCommand(process.execPath, [tsc, "--strict", "--module", "nodenext", "extension.mts"], {
    cwd: extensionDirectory, timeout: 10_000,
  });
  const pluginManifests = await Promise.all(pluginPacks.map(async (file) => {
    const { stdout } = await runCommand("tar", ["-xOf", join(packs, file), "package/package.json"]);
    const { name, version } = JSON.parse(stdout);
    return { file, name, version };
  }));
  const extensionName = "hyperbot-external-extension";
  const extensionVersion = "1.0.0";
  await writeFile(join(extensionDirectory, "package.json"), JSON.stringify({
    name: extensionName, version: extensionVersion, private: true, type: "module",
    exports: "./extension.mjs", files: ["extension.mjs", "SKILL.md"],
    dependencies: Object.fromEntries(pluginManifests.map(({ name, version }) => [name, version])),
  }));
  await runCommand("pnpm", ["pack", "--pack-destination", consumer], { cwd: extensionDirectory, timeout: 10_000 });
  await Promise.all(pluginPacks.filter((file) => file !== contracts).map((file) => copyFile(join(packs, file), join(consumer, file))));
  const overrides = Object.fromEntries(pluginManifests.map(({ name, file }) => [name, `file:./${file}`]));
  await writeFile(join(consumer, "pnpm-workspace.yaml"), `overrides: ${JSON.stringify(overrides)}\n`);
  await runCommand("pnpm", ["add", "--offline", "--ignore-scripts", `./${extensionName}-${extensionVersion}.tgz`], {
    cwd: consumer, timeout: 15_000,
  });
  const extensionPath = await realpath(createRequire(join(consumer, "package.json")).resolve(extensionName));
  assert(extensionPath.startsWith(consumerModules));
  await rm(extensionDirectory, { recursive: true });
  seedLegacyDatabase(db);

  let modelCalls = 0;
  let extensionNotes, installedSkills, sawRunHook, sawMcp;
  const server = createServer(async (request, response) => {
    const parts = [];
    for await (const chunk of request) parts.push(chunk);
    const body = JSON.parse(Buffer.concat(parts));
    if (body.tools?.some(({ function: definition }) => definition.name === toolName)) {
      const result = body.messages.find(({ role, tool_call_id }) => role === "tool" && tool_call_id === "release-status");
      if (!result) {
        extensionNotes = JSON.parse(body.messages.findLast(({ role }) => role === "user").content).bot_notes;
        sawRunHook = body.messages.some(({ role, content }) => role === "system" && content.includes("Packaged release hook is active."));
        const exposed = new Set(body.tools.map(({ function: definition }) => definition.name));
        sawMcp = exposed.has("mcp_release_read") && exposed.has("mcp_release_resource_notes");
        installedSkills = body.tools.find(({ function: definition }) => definition.name === "read_skill")?.function.parameters.properties.name.enum;
      }
      const message = result ? { role: "assistant", content: result.content }
        : { role: "assistant", content: null, tool_calls: [{ id: "release-status", type: "function", function: {
          name: toolName, arguments: "{}",
        } }] };
      modelReply(response, body, message, { id: `release-${++modelCalls}`, model: "headless-fixture" });
      return;
    }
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
    HYPERBOT_COMPOSIO_API_KEY: "", HYPERBOT_COMPOSIO_TOOLKITS: "",
    HYPERBOT_DESKTOP_IMAGE: "",
    HYPERBOT_PROFILE: "application",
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
  const installedAgentCore = await import(pathToFileURL(requirePlatform.resolve("@hyperbot/agent-core")).href);
  assert.equal(typeof installedAgentCore.nativeAttachmentReaderPlugin, "function");
  const workerRuntime = new installedAgentCore.WorkerRuntime(new URL(worker.address), workerToken);
  assert.deepEqual(await workerRuntime.readAttachment("pdf", pdfWithText("Packaged document reader"), 0, AbortSignal.timeout(10_000)),
    { text: "Packaged document reader", nextOffset: null });
  const startHost = async (database = db, extension = "") => start(t, process.execPath, serverFile, {
    ...hostEnv, HYPERBOT_DB: database, HYPERBOT_WORKER_URL: worker.address, HYPERBOT_PROFILE: await writeProfile(directory, [extension].filter(Boolean)),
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
  const botCreationKey = randomUUID();
  const createdBot = await installed.createBot("Candidate Bot", "Stay available after restoration.", { idempotencyKey: botCreationKey });
  const createdComputer = await installed.botComputer(createdBot.id);
  const created = await installed.createConversation("legacy-bot", creationKey);
  assert.notEqual(created.id, legacyCreated.id);
  assert((await installed.automationDestinations("legacy-bot")).conversations.some(({ id }) => id === created.id));
  const year = new Date().getUTCFullYear() + 1;
  const scheduleKey = randomUUID();
  const scheduleSpec = {
    name: "Headless schedule", botId: "legacy-bot", conversationId: created.id, instruction: "Summarize the notes.",
    timeZone: "UTC", cadence: "once", startAtLocal: `${year}-01-15T09:00`,
  };
  const schedule = await installed.createAutomation("schedule", scheduleSpec, scheduleKey);
  assert.equal((await client.listSchedules()).find(({ id }) => id === schedule.id)?.conversationId, created.id);
  const webhookKey = randomUUID();
  const webhookSpec = { name: "Headless Webhook", botId: "legacy-bot", conversationId: created.id, instruction: "Record the event." };
  const webhook = await installed.createWebhook(webhookSpec, webhookKey);
  assert.match(webhook.secret, /^[a-f0-9]{64}$/);
  const computer = await client.botComputer("legacy-bot");
  await client.setBotTool("legacy-bot", "save_text_artifact", true);
  const key = randomUUID();
  const candidateTask = "Save a headless candidate file using the old note";
  const submitted = await client.sendMessage("legacy-private", candidateTask, key);
  let approval;
  const deadline = AbortSignal.timeout(10_000);
  while (!(approval = (await client.listActions(submitted.id))[0])) await sleep(30, undefined, { signal: deadline });
  assert.equal(approval.toolName, "save_text_artifact");
  const queued = await client.sendMessage("legacy-private", "Cancel this queued task", randomUUID());
  await assert.rejects(installed.cancelRun(queued.id, 1), { status: 409, code: "run_attempt_changed" });
  assert.equal((await client.getRun(queued.id)).state, "queued");
  assert.equal((await client.cancelRun(queued.id)).state, "cancelled");
  await client.resolveAction(approval.id, { decision: "approve" });
  const final = await client.waitForRun(submitted.id, undefined, AbortSignal.timeout(10_000));
  assert.equal(final.output, "Headless result delivered.", worker.diagnostics());
  const memoryRecall = { strategy: { id: "agent-core-bm25", version: "1" }, selectedCount: 1 };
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
  host = await startHost(restoredDb, extensionPath);
  client = new HyperbotClient(host.address, token);
  assert.deepEqual(await client.botComputer("legacy-bot"), computer);
  assert.equal((await client.getRun(final.id)).output, final.output);
  assert.equal(await (await client.downloadArtifact(artifact.id)).text(), "# Compatible release\n");
  assert.equal((await client.sendMessage("legacy-private", candidateTask, key)).id, final.id);
  installed = new InstalledClient(host.address, token);
  assert.equal((await installed.capabilities()).apiVersion, 1);
  assert.deepEqual(await installed.createSchedule(scheduleSpec, scheduleKey), schedule);
  assert.deepEqual(await installed.createAutomation("webhook", webhookSpec, webhookKey), { rule: webhook.rule, replayed: true });
  assert.deepEqual(await installed.createBot("Candidate Bot", "Stay available after restoration.", { idempotencyKey: botCreationKey }), createdBot);
  assert.deepEqual(await installed.botComputer(createdBot.id), createdComputer);
  assert.equal((await installed.getRun(final.id)).output, final.output);
  assert.deepEqual(await installed.conversationRunSnapshot("legacy-private"), {
    runs: await client.listRuns("legacy-private"), eventCursor: events.at(-1).id,
  });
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
  assert((await installed.capabilities()).botTools.includes(toolName));
  await installed.setBotTool("legacy-bot", toolName, true);
  const extensionRun = await installed.sendMessage("legacy-private", "Read the extension status using the old note", randomUUID());
  const extensionResult = await installed.waitForRun(extensionRun.id, undefined, AbortSignal.timeout(10_000));
  assert.equal(extensionResult.state, "succeeded");
  assert.equal(extensionResult.output, extensionReply);
  assert.deepEqual((await installed.runContext(extensionRun.id)).memoryRecall,
    { strategy: { id: "release-keyword", version: "2" }, selectedCount: 1 });
  assert.deepEqual(extensionNotes, ["old note"]);
  assert.deepEqual(installedSkills, ["release-status"]);
  assert.equal(sawRunHook, true);
  assert.equal(sawMcp, true);
  assert.equal(modelCalls, 4);

  await stop(host.child);
  const embeddedProfile = await writeProfile(directory, [extensionPath], [], "minimal");
  const applicationFile = join(directory, "embedded.mjs");
  await writeFile(applicationFile, `
    import { registerHooks } from "node:module";
    import { setTimeout as sleep } from "node:timers/promises";
    import { openSqliteRuntimeStorage, persistenceServices } from ${JSON.stringify(pathToFileURL(requirePlatform.resolve("@hyperbot/persistence")).href)};
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === "@hyperbot/http") throw new Error("The embedded platform loaded the public API");
      return next(specifier, context);
    } });
    const { openHyperbot } = await import(${JSON.stringify(pathToFileURL(platformFile).href)});
    const application = await openHyperbot({
      database: process.env.HYPERBOT_DB, profile: process.env.HYPERBOT_PROFILE,
      worker: { url: process.env.HYPERBOT_WORKER_URL, token: process.env.HYPERBOT_WORKER_TOKEN },
      plugins: [{ id: "release-runtime-store", version: "1", provides: [persistenceServices.storeFactory], activate(host) {
        host.provide(persistenceServices.storeFactory, (options) => {
          const storage = openSqliteRuntimeStorage(options);
          return { ...storage, store: new Proxy(Object.create(null), { get(_target, key) {
            const value = Reflect.get(storage.store, key);
            return typeof value === "function" ? value.bind(storage.store) : value;
          } }) };
        });
      } }],
    });
    try {
      if (Object.getPrototypeOf(application.store) !== null) throw new Error("The packaged runtime ignored the storage provider");
      const { run } = application.store.enqueue("legacy-bot", "legacy-private", "Read the embedded release status.", "embedded-release");
      application.queue.wake();
      const signal = AbortSignal.timeout(10_000);
      let result;
      do {
        await sleep(20, undefined, { signal });
        result = application.store.getRun(run.id);
      } while (result.state === "queued" || result.state === "running");
      console.log(JSON.stringify({ state: result.state, output: result.output }));
    } finally {
      await application.close();
    }
  `);
  const embedded = await runCommand(process.execPath, [applicationFile], {
    cwd: directory, env: { ...process.env, HYPERBOT_DB: restoredDb, HYPERBOT_PROFILE: embeddedProfile,
      HYPERBOT_WORKER_URL: worker.address, HYPERBOT_WORKER_TOKEN: workerToken },
    timeout: 15_000,
  });
  assert.deepEqual(JSON.parse(embedded.stdout), { state: "succeeded", output: extensionReply });
  assert.equal(modelCalls, 6);
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { WorkerRuntime } from "../packages/agent-core/dist/index.js";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { createApi } from "../packages/http/dist/api.js";
import { Store } from "../packages/persistence/dist/store.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { modelReply } from "./support/openai.mjs";
import { start, stop } from "./support/process.mjs";
import { writeProfile } from "./support/profiles.mjs";

test("profiles replace memory, attachment, and desktop tools independently while binding paused calls to their providers", { timeout: 45_000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-tool-composition-"));
  const database = join(folder, "runs.sqlite");
  const model = createServer(async (req, res) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    const content = body.messages.findLast(({ role }) => role === "user").content;
    const context = content.startsWith("{") ? JSON.parse(content) : { current_request: content };
    const reply = body.messages.findLast(({ role }) => role === "tool");
    const input = context.current_request;
    const call = input.startsWith("Propose") ? ["propose_bot_memory", { text: input.slice(8) }]
      : input.startsWith("Inspect") ? ["read_artifact", { artifact_id: context.input_artifacts?.[0]?.id }]
      : input.startsWith("Export") ? ["computer_export_file", { path: "Downloads/test.txt" }] : ["computer_read_window", {}];
    const offered = body.tools?.some(({ function: tool }) => tool.name === call[0]);
    const response = offered && !reply ? { role: "assistant", content: null, tool_calls: [{ id: randomUUID(), type: "function",
      function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } : { role: "assistant", content: reply?.content ?? "Unavailable" };
    modelReply(res, body, response, { id: randomUUID(), model: "tool-composition" });
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  let app;
  let server;
  let worker;
  t.after(async () => {
    await app?.close();
    if (server) await stop(server.child);
    if (worker) await stop(worker.child);
    await new Promise((resolve) => model.close(resolve));
    await rm(folder, { recursive: true, force: true });
  });
  const token = "hyperbot-tool-composition-owner";
  const workerToken = "hyperbot-tool-composition-worker";
  worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: "tool-composition",
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, HYPERBOT_MODEL_KEY: "fixture",
  }, "Hyperbot worker listening at ");
  const store = new Store(database);
  app = createApi({ store, token, runtime: new WorkerRuntime(new URL(worker.address), workerToken),
    compressor: new RecentTurns(), memories: store, retriever: new KeywordMemories() });
  let client = new HyperbotClient(await app.listen({ host: "127.0.0.1", port: 0 }), token);
  const bot = await client.createBot("Provider fixture", "Use the requested tool.", { enabledTools: ["propose_bot_memory"] });
  const chat = await client.createConversation(bot.id);
  const send = (text) => client.sendMessage(chat.id, text, randomUUID());
  const done = (run) => client.waitForRun(run.id, undefined, AbortSignal.timeout(8_000));
  async function approval(run) {
    const signal = AbortSignal.timeout(8_000);
    for (;;) {
      const [action] = await client.listActions(run.id);
      if (action) return action;
      await sleep(25, undefined, { signal });
    }
  }
  async function launch(profile = "application") {
    server = await start(t, process.execPath, "apps/server/dist/main.js", {
      HYPERBOT_API_TOKEN: token, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: worker.address,
      HYPERBOT_PORT: "0", HYPERBOT_DB: database, HYPERBOT_PROFILE: profile, HYPERBOT_DESKTOP_SOCKET: "",
      HYPERBOT_COMPOSIO_TOOLKITS: "", HYPERBOT_COMPOSIO_API_KEY: "",
    }, "Hyperbot API listening at ");
    client = new HyperbotClient(server.address, token);
  }

  const oldRun = await send("Propose Prefer small diagrams");
  const oldAction = await approval(oldRun);
  await app.close();
  app = undefined;
  await launch();
  assert.deepEqual(await client.listActions(oldRun.id), [oldAction]);
  await client.resolveAction(oldAction.id, { decision: "approve" });
  assert.equal((await done(oldRun)).state, "succeeded");
  assert.equal((await client.listMemories(bot.id))[0].text, "Prefer small diagrams");

  const pending = await send("Propose This must not transfer");
  const pendingAction = await approval(pending);
  await stop(server.child);
  const path = join(folder, "tools.mjs");
  await writeFile(path, `
    import { toolServices, platformServices } from ${JSON.stringify(new URL("../packages/core/dist/index.js", import.meta.url).href)};
    import { executionToolServices } from ${JSON.stringify(new URL("../packages/execution/dist/index.js", import.meta.url).href)};
    import { ComputerManager, computerServices } from ${JSON.stringify(new URL("../packages/execution/dist/computers.js", import.meta.url).href)};
    import { DesktopTools } from ${JSON.stringify(new URL("../packages/execution/dist/computer-tools.js", import.meta.url).href)};
    import { MemoryTools } from ${JSON.stringify(new URL("../packages/execution/dist/memory-tools.js", import.meta.url).href)};
    import { AttachmentTools } from ${JSON.stringify(new URL("../packages/execution/dist/task-materials.js", import.meta.url).href)};
    import { persistenceServices as state } from ${JSON.stringify(new URL("../packages/persistence/dist/index.js", import.meta.url).href)};
    const { store, memories, artifacts } = state;
    export default { apiVersion: 1, id: "capability-tools", version: "1", plugins: [
      { id: "fixture-memory", version: "1", requires: [store, memories], provides: [toolServices.memory], activate(host) {
        const db = host.require(store);
        class ApprovedMemory extends MemoryTools {
          async execute(...args) { await super.execute(...args); return { content: "Saved by the memory plugin." }; }
        }
        host.provide(toolServices.memory, new ApprovedMemory(host.require(memories), (scope) => db.ownsBot(scope.botId, scope.userId)));
      } },
      { id: "fixture-attachments", version: "1", requires: [store, artifacts], provides: [toolServices.attachments], activate(host) {
        const attachment = new AttachmentTools(host.require(store), host.require(artifacts), {
          id: "fixture-reader", version: "1", supports: () => true,
          read(_ref, bytes) { return { text: "Read by the attachment plugin: " + Buffer.from(bytes).toString(), nextOffset: null }; },
        });
        host.provide(toolServices.attachments, attachment);
      } },
      { id: "bot-computer", version: "1", provides: [platformServices.computerBackend], activate(host) {
        const running = new Set();
        host.provide(platformServices.computerBackend, { backend: { width: 1024, height: 768,
          async running() { return [...running]; }, async start(id) { running.add(id); }, async stop(id) { running.delete(id); },
          async input() {}, async clearClipboard() {}, async readWindow() { return "Window content"; },
          async exportFile() { return Buffer.from("Fixture desktop export"); } } });
      } },
      { id: "fixture-desktop-tools", version: "1", provides: [executionToolServices.desktop], activate(host) {
        class OperatorDesktop extends DesktopTools {
          async execute(...args) { const result = await super.execute(...args); return { ...result, content: "Read by the desktop plugin: " + result.content }; }
        }
        host.provide(executionToolServices.desktop, (db, computer, files) => new OperatorDesktop(db, computer, files));
      } },
      { id: "fixture-computer-manager", version: "1", requires: [store, platformServices.computerBackend],
        provides: [computerServices.manager], async activate(host) {
          const { backend } = host.require(platformServices.computerBackend);
          const computers = new ComputerManager(host.require(store), backend, 1, 600000, Date.now, "external-fixture");
          host.onDispose(() => computers.close());
          await computers.start();
          host.provide(computerServices.manager, computers);
        },
      },
    ] };
  `);
  await launch(await writeProfile(folder, [path]));
  const closed = await client.getRun(pending.id);
  assert.deepEqual([closed.state, closed.error], ["interrupted", "continuation_unavailable"]);
  await assert.rejects(client.resolveAction(pendingAction.id, { decision: "approve" }), { status: 409 });
  assert.equal((await client.listMemories(bot.id)).length, 1);

  const fresh = await send("Propose Prefer short titles");
  const freshAction = await approval(fresh);
  await client.resolveAction(freshAction.id, { decision: "approve" });
  assert.equal((await done(fresh)).output, "Saved by the memory plugin.");
  const attachment = await client.uploadArtifact("report.txt", new Blob(["Fixture report"]), randomUUID());
  const read = await client.createRun(bot.id, "Inspect the attachment", randomUUID(), { artifactIds: [attachment.id] });
  assert.deepEqual(JSON.parse((await done(read)).output), { text: "Read by the attachment plugin: Fixture report", next_offset: null });
  const unread = await client.createRun(bot.id, "Inspect the attachment", randomUUID());
  assert.equal((await done(unread)).output, "Unavailable");
  await client.setBotTool(bot.id, "computer_read_window", true);
  const desktop = await client.createRun(bot.id, "Read the desktop window", randomUUID());
  assert.match((await done(desktop)).output, /Read by the desktop plugin: .*Window content/);

  await client.setBotTool(bot.id, "computer_export_file", true);
  const exportRun = await client.createRun(bot.id, "Export the desktop attachment", randomUUID());
  const exportAction = await approval(exportRun);
  await stop(server.child);
  const updated = join(folder, "tools-revised.mjs");
  const source = await readFile(path, "utf8");
  await writeFile(updated, source.replace('id: "fixture-computer-manager", version: "1"', 'id: "fixture-computer-manager", version: "2"'));
  await launch(await writeProfile(folder, [updated]));
  assert.equal((await done(exportRun)).error, "continuation_unavailable");
  await assert.rejects(client.resolveAction(exportAction.id, { decision: "approve" }), { status: 409 });
  assert.deepEqual(await client.listArtifacts(exportRun.id), []);
});

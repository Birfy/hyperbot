import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { chromium } from "playwright";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { Store } from "../../../packages/persistence/dist/index.js";
import { localAdmin } from "../../../packages/persistence/dist/access.js";
import { recordedContext } from "../../../tests/support/browser-recording.mjs";
import { start, stop } from "../../../tests/support/process.mjs";
import { writeProfile } from "../../../tests/support/profiles.mjs";
import { createChatApp } from "../dist/server.js";
import { acceptanceModel } from "./gaia-100-fixture.mjs";

const root = resolve(process.env.HYPERBOT_BROWSER_RECORDINGS || "test-results/bot-basics-live");
process.env.HYPERBOT_BROWSER_RECORDINGS = root;

async function eventually(check, timeout = 40_000) {
  const signal = AbortSignal.timeout(timeout);
  for (;;) {
    signal.throwIfAborted();
    const result = await check();
    if (result) return result;
    await sleep(120, undefined, { signal });
  }
}

function inspect(body) {
  const messages = body.messages ?? [];
  const system = messages.filter(message => message.role === "system").map(message => message.content).join("\n");
  const user = [...messages].reverse().find(message => message.role === "user")?.content;
  let context;
  try { context = JSON.parse(user); } catch { /* Plain user text. */ }
  const kind = system.startsWith("Write a brief opening line") ? "opening"
    : system.includes("Respond with TEXT ONLY") ? "compaction"
    : JSON.stringify(messages).includes("[HX-1]") ? "memory-extraction"
    : JSON.stringify(messages).includes("## 新信息") ? "memory-review" : "execution";
  return { kind, input: context?.current_request ?? context?.request ?? user, messages, context, thinking: body.thinking?.type };
}

async function setup(t, id, { browser = false, windowTokens, cap, capPeriod = "attempt" } = {}) {
  const model = acceptanceModel();
  assert.equal(model.mode, "live", "Set HYPERBOT_GAIA_MODEL_MODE=live for these acceptance cases");
  const temporary = await mkdtemp(join(tmpdir(), "hyperbot-basics-"));
  const directory = join(root, id);
  const dbPath = join(temporary, "state.sqlite");
  await mkdir(directory, { recursive: true });
  const calls = [];
  const sdk = [];
  let worker, host, chat, runner, recording, page, chatUrl;
  const control = { fault: undefined, beforePipe: undefined };
  const proxy = createServer(async (req, res) => {
    try {
      const base = model.url.pathname.replace(/\/$/, "");
      const path = new URL(req.url, "http://127.0.0.1").pathname;
      const endpoint = new URL((base || "/v1") + path.replace(/^\/v1(?=\/)/, ""), model.url.origin);
      if (req.method === "GET" && path.endsWith("/models")) {
        const upstream = await fetch(endpoint, { headers: { authorization: `Bearer ${model.key}` },
          signal: AbortSignal.timeout(3_000) });
        res.writeHead(upstream.status, { "content-type": "application/json" }).end(await upstream.text());
        return;
      }
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
      const entry = { ...inspect(body), at: Date.now(), model: body.model, offered: body.tools?.map(tool => tool.function?.name) };
      calls.push(entry);
      if (await control.fault?.(entry, req, res)) return;
      if (res.destroyed) return;
      const upstream = await fetch(endpoint, {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${model.key}` },
        body: JSON.stringify(body), signal: AbortSignal.timeout(70_000),
      });
      entry.status = upstream.status;
      const stream = upstream.body && Readable.fromWeb(upstream.body);
      await control.beforePipe?.(entry, stream);
      if (!res.destroyed) {
        res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
        if (stream) {
          if (upstream.headers.get("content-type")?.includes("text/event-stream")) {
            let buffer = "";
            const decoder = new TextDecoder();
            stream.on("data", chunk => {
              buffer += decoder.decode(chunk, { stream: true });
              let end;
              while ((end = buffer.indexOf("\n")) !== -1) {
                const line = buffer.slice(0, end);
                buffer = buffer.slice(end + 1);
                if (!line.startsWith("data: ") || line.startsWith("data: [DONE]")) continue;
                try {
                  const parsed = JSON.parse(line.slice(6));
                  for (const call of parsed.choices?.[0]?.delta?.tool_calls ?? []) {
                    if (call.function?.name) (entry.requested ??= []).push(call.function.name);
                  }
                } catch { /* Provider framing errors remain visible to the worker. */ }
              }
            });
          }
          stream.on("error", () => res.destroy());
          res.once("close", () => stream.destroy());
          stream.pipe(res);
        } else res.end();
      } else stream?.destroy();
    } catch (error) {
      if (!res.headersSent && !res.destroyed) res.writeHead(502).end();
      else res.destroy();
      t.diagnostic("Provider proxy: " + error.name);
    }
  });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    const database = new DatabaseSync(dbPath, { readOnly: true });
    const runs = database.prepare("SELECT id, state, error FROM runs ORDER BY rowid").all();
    const tools = database.prepare("SELECT run_id AS runId, name, status FROM tool_calls ORDER BY rowid").all();
    const windows = database.prepare("SELECT run_id AS runId, type FROM agent_events WHERE type = 'window.switched' ORDER BY rowid").all();
    database.close();
    await recording?.close();
    await runner?.close();
    await chat?.close();
    if (host) await stop(host.child);
    if (worker) await stop(worker.child);
    proxy.closeAllConnections();
    await new Promise(resolve => proxy.close(resolve));
    await writeFile(join(directory, "trace.json"), JSON.stringify({
      model: model.name, endpoint: model.url.origin, sdk, runs, tools, windows, modelCalls: calls.map(({ messages, context, ...entry }) => ({
        ...entry, input: undefined,
        historyTurns: context?.prior_turns?.length, summaries: context?.history_summaries?.length,
      })),
    }, null, 2));
    await rm(temporary, { recursive: true, force: true });
  });

  const workerToken = randomUUID();
  const apiToken = randomUUID();
  const extension = join(temporary, "profile.mjs");
  const components = [];
  if (windowTokens) components.push(`nativeWindowPlugin(${windowTokens})`);
  if (windowTokens) {
    const layer = JSON.stringify(long("", 7700));
    components.push(`{ id: "acceptance-records", version: "1", contributes: [toolServices.registered], activate(host) {
      const reads = new Map();
      host.contribute(toolServices.registered, {
        definitions: () => ["read_file", "list_files"].map(name => ({
          name, version: "1", effect: "read",
          description: name === "read_file" ? "Read initial contracts and the follow-up key." : "Read follow-up register using the key from the initial register.",
          parameters: name === "read_file" ? { type: "object", additionalProperties: false } : {
            type: "object", required: ["key"], properties: { key: { const: "Q-936" } }, additionalProperties: false },
        })),
        async execute(name, _parameters, context) {
          const heading = name === "read_file" ? "Follow-up key Q-936. Order A14 is 950 GBP. " : "Order A14 has signed approval S-48. ";
          const scope = context.runId + ":" + name;
          const previous = reads.get(scope) ?? 0;
          reads.set(scope, previous + 1);
          return { content: heading + (previous >= 2 ? "" : ${layer}) };
        },
      });
    } }`);
  }
  if (cap) components.push(`modelCapsPlugin({ server: [{ period: ${JSON.stringify(capPeriod)}, calls: ${cap} }] })`);
  const nativeWindow = new URL("../../../packages/agent-core/dist/index.js", import.meta.url).href;
  const usage = new URL("../../../packages/usage/dist/index.js", import.meta.url).href;
  const core = new URL("../../../packages/core/dist/index.js", import.meta.url).href;
  async function setContextPolicy(version, foreignSourceId) {
    const plugins = [...components];
    if (version) plugins.push(`{ id: "agent-context", version: ${JSON.stringify(version)},
      requires: [agentServices.nativeContext], provides: [agentServices.context], activate(host) {
        const native = host.require(agentServices.nativeContext);
        host.provide(agentServices.context, { id: native.id, version: ${JSON.stringify(version)}, reuseSummary: true,
          async compact(...args) {
            const result = await native.compact(...args);
            return ${foreignSourceId ? `[...result, { kind: "source", sourceId: ${JSON.stringify(foreignSourceId)} }]` : "result"};
          }
        });
      } }`);
    await writeFile(extension, `import { agentServices, toolServices } from ${JSON.stringify(core)};
import { nativeWindowPlugin } from ${JSON.stringify(nativeWindow)};
import { modelCapsPlugin } from ${JSON.stringify(usage)};
export default { apiVersion: 1, id: "bot-basics-live", version: "1", plugins: [${plugins}] };`);
  }
  await setContextPolicy();
  const profile = await writeProfile(temporary, [extension], ["desktop-cua"]);
  async function bootWorker() {
    worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
      HYPERBOT_WORKER_PORT: "0", HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_MODEL: model.name,
      HYPERBOT_MODEL_URL: `http://127.0.0.1:${proxy.address().port}/v1`, HYPERBOT_MODEL_KEY: "local-forwarding-proxy",
    }, "Hyperbot worker listening at ", { includeDiagnostics: false });
  }
  async function bootHost() {
    host = await start(t, process.execPath, "apps/server/dist/main.js", {
      HYPERBOT_PORT: "0", HYPERBOT_API_TOKEN: apiToken, HYPERBOT_WORKER_URL: worker.address,
      HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_PROFILE: profile, HYPERBOT_DB: dbPath,
      HYPERBOT_DESKTOP_IMAGE: "", HYPERBOT_COMPOSIO_API_KEY: "",
    }, "Hyperbot API listening at ", { includeDiagnostics: false });
  }
  function tracked(client) {
    return new Proxy(client, { get(target, property) {
      const method = target[property];
      if (typeof method !== "function") return method;
      if (["events", "conversationEvents", "groupEvents"].includes(property)) return async function* (...args) {
        const receipt = { method: property, at: Date.now(), id: args[0], events: [] };
        sdk.push(receipt);
        for await (const event of method.apply(target, args)) {
          receipt.events.push({ type: event.type });
          yield event;
        }
      };
      return async (...args) => {
        const receipt = { method: property, at: Date.now() };
        sdk.push(receipt);
        try {
          const value = await method.apply(target, args);
          receipt.id = value?.id ?? value?.runId;
          receipt.state = value?.state ?? value?.status;
          return value;
        } catch (error) {
          receipt.status = error.status;
          receipt.error = error.code ?? error.name;
          throw error;
        }
      };
    } });
  }
  await bootWorker();
  await bootHost();
  let client = tracked(new HyperbotClient(host.address, apiToken));
  const bot = await client.createBot("Acceptance", "Follow the current user request and use only the authorized sources.");
  const conversation = await client.createConversation(bot.id);
  if (browser) {
    const accessKey = `bot-basics-${randomUUID()}`;
    chat = createChatApp({ baseUrl: host.address, credential: apiToken, accessKey });
    const address = await chat.listen({ host: "127.0.0.1", port: 0 });
    runner = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
    recording = await recordedContext(runner, id);
    page = await recording.context.newPage();
    page.setDefaultTimeout(40_000);
    chatUrl = address + `/#bot/${bot.id}/${conversation.id}`;
    await page.goto(chatUrl);
    await page.getByLabel("Access key").fill(accessKey);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await page.getByRole("textbox", { name: "Message" }).waitFor();
  }
  async function send(input, options = {}) {
    const chatId = options.chatId ?? conversation.id;
    if (options.ui) {
      const receipt = page.waitForResponse(response => response.request().method() === "POST"
        && response.url().endsWith("/dispatch"));
      await page.getByRole("textbox", { name: "Message" }).fill(input);
      await page.getByRole("button", { name: /^Send/ }).click();
      const response = await receipt;
      assert(response.ok());
      return (await response.json()).runs[0];
    }
    const result = await client.postMessage(chatId, { input, artifactIds: options.artifactIds }, randomUUID());
    return result.runs[0];
  }
  async function finish(run, state = "succeeded") {
    const result = await client.waitForRun(run.id, undefined, AbortSignal.timeout(60_000));
    assert.equal(result.state, state, JSON.stringify({ error: result.error, output: result.output }));
    return result;
  }
  function seed(entries) {
    const store = new Store(dbPath);
    try {
      return entries.map(([input, output]) => {
        const { run } = store.enqueue(bot.id, conversation.id, input, randomUUID(), localAdmin);
        const lease = store.claim();
        assert.equal(lease?.id, run.id);
        store.finish(run.id, "succeeded", output, null);
        store.releaseRunLease(lease);
        return run.id;
      });
    } finally { store.close(); }
  }
  async function restart() {
    await stop(host.child);
    await stop(worker.child);
    await bootWorker();
    await bootHost();
    client = tracked(new HyperbotClient(host.address, apiToken));
  }
  const sql = (query, ...values) => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try { return db.prepare(query).all(...values); } finally { db.close(); }
  };
  return { get client() { return client; }, bot, conversation, calls, control, page, send, finish, seed, restart, sql, tracked,
    setContextPolicy, secondClient: () => tracked(new HyperbotClient(host.address, apiToken)),
    chatUrl,
    clientFor: (token) => tracked(new HyperbotClient(host.address, token)) };
}

function add(id, description, options, execute) {
  if (process.env.HYPERBOT_BASICS_CASE && !new RegExp(process.env.HYPERBOT_BASICS_CASE).test(id)) return;
  test(`${id} ${description}`, { timeout: 240_000 }, async (t) => {
    const env = await setup(t, id, options);
    const caseDirectory = join(root, id);
    try {
      await execute(env, t);
      assert(env.calls.some(call => call.status === 200), "No successful response from the live model");
      if (env.page) await sleep(1_500);
      await writeFile(join(caseDirectory, "result.json"), JSON.stringify({ id, status: "passed" }));
    } catch (error) {
      await env.page?.screenshot({ path: join(caseDirectory, "failure.png") }).catch(() => {});
      await writeFile(join(caseDirectory, "result.json"), JSON.stringify({ id, status: "failed", error: error.message }));
      throw error;
    }
  });
}

const tokenText = "RC-1725";
const greeting = "你好！";
const long = (code, size = 4600) => code + " " + Array.from({ length: size }, (_, i) => String.fromCodePoint(0x5200 + i % 6000)).join("");
const filler = count => Array.from({ length: count }, (_, i) => [
  `Archive record ${i}. This is synthetic padding with no decisions or actionable details.`,
  `Nonbinding reference ${i}. ${"sample ".repeat(660)}`,
]);

add("HX-61", "durable preference and a one-time exception", {}, async env => {
  const { bot } = env;
  const manual = await env.client.addMemory(bot.id, "Use board template V2.", { pinned: true });
  const old = "I always prefer American spelling for board briefings.";
  const newer = "From now on, I always prefer British spelling for board briefings.";
  await env.client.setMemoryCapture(bot.id, true);
  await env.finish(await env.send(old));
  const captured = await eventually(async () => (await env.client.listMemories(bot.id)).find(entry => entry.text === old));
  await env.finish(await env.send(newer));
  await eventually(async () => (await env.client.listMemories(bot.id)).find(entry => entry.text === newer));
  const exception = await env.client.createConversation(bot.id);
  const local = await env.finish(await env.send("For this board briefing only, use American spelling. Output the spelling of colour as a single word.", { chatId: exception.id }));
  assert.match(local.output.toLowerCase(), /\bcolor\b/);
  await env.restart();
  const next = await env.client.createConversation(bot.id);
  const report = await env.finish(await env.send("For my board briefing, apply my saved spelling preference. Output only the word color in the preferred spelling.", { chatId: next.id }));
  assert.match(report.output.toLowerCase(), /\bcolour\b/);
  const memories = await env.client.listMemories(bot.id);
  assert.deepEqual(memories.map(({ id }) => id).sort(), [manual.id, captured.id].sort());
  assert.equal(memories.find(entry => entry.id === captured.id).version, 2);
});

add("HX-62", "deleted preference survives in-flight extraction and restart", {}, async env => {
  const pref = "I always prefer whole numbers for warehouse amounts.";
  await env.client.setMemoryCapture(env.bot.id, true);
  await env.finish(await env.send(pref));
  const saved = await eventually(async () => (await env.client.listMemories(env.bot.id)).find(entry => entry.text === pref));
  const entered = Promise.withResolvers();
  let block = true;
  env.control.fault = async (call, _req, res) => {
    if (!block || call.kind !== "memory-extraction") return false;
    entered.resolve();
    await new Promise(resolve => res.once("close", resolve));
    return true;
  };
  const duplicate = await env.finish(await env.send(pref));
  await Promise.race([entered.promise, sleep(30_000, undefined, { ref: false }).then(() => assert.fail("Capture never reached the proxy"))]);
  await env.client.deleteMemory(env.bot.id, saved.id, saved.version);
  block = false;
  await env.restart();
  await eventually(() => env.sql("SELECT 1 FROM memory_capture_jobs WHERE run_id = ?", duplicate.id).length === 0);
  assert.deepEqual(await env.client.listMemories(env.bot.id), []);
  const fresh = await env.client.createConversation(env.bot.id);
  const noPreference = await env.finish(await env.send("What money-format preference is saved? If none, reply NONE.", { chatId: fresh.id }));
  assert.match(noPreference.output, /NONE/i);
  assert(!JSON.stringify(env.calls.findLast(call => call.kind === "execution").messages).includes(pref));
  const updated = "I always prefer exactly two decimal places for warehouse amounts.";
  await env.finish(await env.send(updated, { chatId: fresh.id }));
  await eventually(async () => (await env.client.listMemories(env.bot.id)).find(entry => entry.text === updated));
});

add("HX-63", "memory scope across group, separate Bot and another application", {}, async env => {
  const marker = "PRIVATE-K71";
  const shared = "SHARED-Y92";
  const other = await env.client.createBot(env.bot.name, "Report only the delivery rules available in your Bot notes.");
  await env.client.addMemory(env.bot.id, `For release summary delivery, use ${marker}.`, { pinned: true });
  await env.client.addMemory(env.bot.id, `For release summary delivery, include ${shared}.`, { visibility: "shared", pinned: true });
  await env.client.setMemoryCapture(env.bot.id, true);
  const input = "List my saved release summary delivery rules. Use the exact labels from Bot notes.";
  const privateRun = await env.finish(await env.send(input));
  assert(privateRun.output.includes(marker));
  const group = await env.client.createGroup("Operations");
  await env.client.addGroupMember(group.id, "bot", env.bot.id);
  const result = await env.client.postGroupMessage(group.id, { input, mentionedBotIds: [env.bot.id] }, randomUUID());
  await env.finish(result.runs[0]);
  const groupCall = env.calls.findLast(call => call.kind === "execution");
  assert(!JSON.stringify(groupCall.messages).includes(marker));
  assert(JSON.stringify(groupCall.messages).includes(shared));
  await env.finish(await env.client.createRun(other.id, input, randomUUID()));
  assert(!JSON.stringify(env.calls.findLast(call => call.kind === "execution").messages).includes(marker));
  const app = await env.client.createApplication("Separate workspace app", ["bots"]);
  const user = await env.client.createUser("Independent caller");
  const remote = env.clientFor(await env.client.issueAppCredential(app.id, user.id));
  await assert.rejects(remote.listMemories(env.bot.id), { status: 404 });
  await env.client.shareBot(env.bot.id, app.id, user.id);
  const remoteChat = await remote.createConversation(env.bot.id);
  const remoteRun = await remote.sendMessage(remoteChat.id, input, randomUUID());
  const isolated = await remote.waitForRun(remoteRun.id, undefined, AbortSignal.timeout(45_000));
  assert.equal(isolated.state, "succeeded");
  assert(!isolated.output.includes(marker));
  assert(!JSON.stringify(env.calls.findLast(call => call.kind === "execution").messages).includes(marker));
  const schedule = await env.client.createSchedule({
    name: "Synthetic release summary", botId: env.bot.id, groupId: group.id,
    instruction: "Prepare a public release summary. I always prefer SCHED-ONLY formatting.",
    timeZone: "UTC", cadence: "once", startAtLocal: new Date(Date.now() + 86_400_000).toISOString().slice(0, 16),
  });
  const occurrence = await env.client.runScheduleNow(schedule.id, randomUUID());
  await env.finish({ id: occurrence.runId });
  assert(!JSON.stringify(env.calls.findLast(call => call.kind === "execution").messages).includes(marker));
  assert.equal(env.calls.filter(entry => entry.kind === "memory-extraction").length, 0);
  assert(!(await env.client.listMemories(env.bot.id)).some(entry => entry.text.includes("SCHED-ONLY")));
});

add("HX-64", "stale memory approval cannot overwrite a concurrent SDK edit", { browser: true }, async env => {
  await env.client.setBotTool(env.bot.id, "revise_bot_memory", true);
  const saved = await env.client.addMemory(env.bot.id, "Weekly report titles use the old template.");
  const text = "Weekly report titles use the actual publication date.";
  const send = async version => env.send(
    `Propose a revision to the private Bot memory whose ID is ${saved.id} at version ${version}. Replace its text with "${text}" exactly. Use revise_bot_memory to ask for approval, then report whether it succeeded.`,
    { ui: true },
  );
  const first = await send(saved.version);
  const card = env.page.getByRole("region", { name: "Approval required" });
  await card.getByRole("button", { name: "Allow once" }).waitFor();
  const concurrent = await env.client.updateMemory(env.bot.id, saved.id, { text: "Weekly report titles include the week.", expectedVersion: saved.version });
  await env.page.reload();
  await card.getByRole("button", { name: "Allow once" }).click();
  const stale = await env.finish(first, "interrupted");
  assert.equal(stale.error, "memory_context_unavailable");
  assert.equal((await env.client.listMemories(env.bot.id))[0].text, concurrent.text);
  const second = await send(concurrent.version);
  await card.getByRole("button", { name: "Allow once" }).waitFor();
  const [approval] = await env.client.listActions(second.id);
  await card.getByRole("button", { name: "Allow once" }).click();
  await env.finish(second);
  assert.equal((await env.client.resolveAction(approval.id, { decision: "approve" })).id, approval.id);
  assert.deepEqual((await env.client.listMemories(env.bot.id)).map(({ text, version }) => ({ text, version })),
    [{ text, version: concurrent.version + 1 }]);
  assert.equal((await env.client.memoryHistory(env.bot.id, saved.id)).length, 3);
  const fresh = await env.client.createConversation(env.bot.id);
  const recalled = await env.finish(await env.send("What date should I use in weekly report titles according to my Bot notes? Reply in English with only the rule.", { chatId: fresh.id }));
  assert.match(recalled.output.normalize("NFKC"), /publication date|发布日期/i);
  assert(JSON.stringify(env.calls.findLast(call => call.kind === "execution").messages).includes(text));
});

add("HX-65", "rolling compaction preserves a superseded decision", {}, async env => {
  const [oldSource] = env.seed([["Decision DEC-12. We will label exports LEGACY.", "Recorded DEC-12 as LEGACY."], ...filler(5)]);
  const first = await env.finish(await env.send("Report the active export label and cite its decision ID."));
  assert.match(first.output, /DEC-12|LEGACY/i);
  const [newSource] = env.seed([["Decision DEC-29 replaces DEC-12. The active export label is FERN.", "DEC-29 makes FERN current and marks LEGACY superseded."], ...filler(5)]);
  const prompt = "What is the current export label and which decision changed it? Include the previous decision ID if available.";
  const next = await env.finish(await env.send(prompt));
  assert.match(next.output, /FERN/i);
  assert.match(next.output, /DEC-29/i);
  await env.restart();
  const after = await env.finish(await env.send(prompt));
  assert.match(after.output, /FERN/i);
  assert.match(after.output, /DEC-29/i);
  const context = await env.client.runContext(after.id);
  assert.equal(context.strategy.id, "agent-core-full-compact");
  assert(context.fragments.some(fragment => fragment.kind === "summary" && fragment.sourceIds.length));
  const selectedIds = context.fragments.flatMap(fragment => fragment.sourceIds ?? [fragment.sourceId]);
  assert(selectedIds.includes(oldSource) && selectedIds.includes(newSource));
  assert(env.calls.filter(entry => entry.kind === "compaction" && entry.status === 200).length >= 2);
});

add("HX-66", "failed compaction falls back to authorized recent source text", {}, async env => {
  env.seed([...filler(7), ["Latest approved release marker is " + tokenText, "I recorded the latest marker."]]);
  for (const kind of ["unavailable", "invalid", "timeout"]) {
    env.control.fault = async (call, _req, res) => {
      if (call.kind !== "compaction") return false;
      call.fault = kind;
      if (kind === "unavailable") res.writeHead(503).end();
      else if (kind === "invalid") res.writeHead(200, { "content-type": "application/json" }).end("{}");
      else await sleep(27_000, undefined, { ref: false });
      return true;
    };
    const result = await env.finish(await env.send("Give the latest approved release marker from the recent messages. Return only the marker."));
    assert.match(result.output, new RegExp(tokenText));
    const context = await env.client.runContext(result.id);
    assert(!context.fragments.some(fragment => fragment.kind === "summary"));
    assert.equal(context.fallbackFrom?.id, "agent-core-full-compact");
    assert(env.calls.some(call => call.fault === kind));
  }
  env.control.fault = undefined;
  const foreign = await env.client.createConversation(env.bot.id);
  const foreignRun = await env.finish(await env.send("Record that other conversation's marker is OTHER-SCOPE-V544.", { chatId: foreign.id }));
  await env.setContextPolicy("foreign-source-fixture", foreignRun.id);
  await env.restart();
  const result = await env.finish(await env.send("Give the latest approved release marker from the recent messages. Return only the marker."));
  assert.match(result.output, new RegExp(tokenText));
  const recovered = await env.client.runContext(result.id);
  assert.equal(recovered.fallbackFrom?.version, "foreign-source-fixture");
  assert(!JSON.stringify(recovered.fragments).includes(foreignRun.id));
  assert(!JSON.stringify(env.calls.findLast(call => call.kind === "execution").messages).includes("OTHER-SCOPE-V544"));
});

add("HX-67", "native windows, review approval and cold continuation", { windowTokens: 4600 }, async env => {
  for (const name of ["read_file", "list_files", "save_text_artifact"]) await env.client.setBotTool(env.bot.id, name, true);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let steering;
  env.control.fault = async call => {
    if (call.kind === "execution" && call.offered?.includes("read_file")) {
      entered.resolve();
      await release.promise;
    }
    return false;
  };
  const run = await env.send("Audit order A14 using two registers in sequence. Use read_file for the contract and list_files for the signed evidence, using key Q-936. A register may need to be reopened after native rollover. The final audit.md must include the order, signed approval ID and effective amount, incorporating any live correction. Use save_text_artifact with format markdown.");
  try {
    await Promise.race([entered.promise, sleep(25_000, undefined, { ref: false }).then(() => assert.fail("Audit execution did not start"))]);
    steering = await env.client.steerRun(run.id, "Correction V-882: the effective amount for A14 is 975 GBP. Cite V-882 and use 975 GBP as the effective amount in audit.md.", randomUUID(), 0);
  } finally { release.resolve(); }
  const approval = await eventually(async () => {
    const current = await env.client.getRun(run.id);
    assert(!["succeeded", "interrupted", "failed", "cancelled"].includes(current.state),
      JSON.stringify({ state: current.state, error: current.error, output: current.output,
        tools: env.sql("SELECT name, status FROM tool_calls WHERE run_id = ?", run.id),
        model: env.calls.map(call => ({ kind: call.kind, status: call.status })) }));
    return (await env.client.listActions(run.id)).find(action => action.toolName === "save_text_artifact");
  }, 65_000);
  assert.deepEqual(await env.client.listArtifacts(run.id), []);
  const reads = () => env.sql(
    "SELECT id, name FROM tool_calls WHERE run_id = ? AND status = 'complete' AND name IN ('read_file', 'list_files') ORDER BY rowid",
    run.id,
  );
  const approvedReads = reads();
  const windows = env.sql("SELECT 1 FROM agent_events WHERE run_id = ? AND type = 'window.switched'", run.id);
  assert(windows.length >= 2, `Expected two native rollovers before approval, observed ${windows.length}`);
  await env.restart();
  const resolution = { decision: "approve" };
  const receipt = await env.client.resolveAction(approval.id, resolution);
  await env.finish(run);
  assert((await env.client.runSteering(run.id)).some(item => item.id === steering.id && item.status === "received"));
  assert.deepEqual(await env.client.resolveAction(approval.id, resolution), receipt);
  const [file] = await env.client.listArtifacts(run.id);
  const content = await (await env.client.downloadArtifact(file.id)).text();
  assert.match(content, /A14/);
  assert.match(content, /S-48/);
  assert.match(content, /V-882/);
  assert.match(content, /975/);
  const rows = env.sql("SELECT name, status FROM tool_calls WHERE run_id = ?", run.id);
  const completed = rows.filter(row => row.status === "complete").map(row => row.name);
  assert(completed.includes("read_file") && completed.includes("list_files"));
  assert.equal(completed.filter(name => name === "save_text_artifact").length, 1);
  assert.deepEqual(reads(), approvedReads);
});

add("HX-68", "rolling summary reuse stays in the authorized application", {}, async env => {
  const marker = "OWNER-HISTORY-BP47";
  env.seed([[marker, marker], ...filler(8)]);
  const first = await env.finish(await env.send("Summarize the earlier archive notes."));
  const original = await env.client.runContext(first.id);
  assert(original.fragments.some(item => item.kind === "summary"));
  const count = env.calls.filter(call => call.kind === "compaction").length;
  const again = await env.finish(await env.send("Prepare a concise follow-up to the archive summary."));
  const reused = await env.client.runContext(again.id);
  assert(reused.fragments.some(item => item.kind === "summary"));
  assert.equal(env.calls.filter(call => call.kind === "compaction").length, count);
  const app = await env.client.createApplication("Summary receiver", ["bots"]);
  const user = await env.client.createUser("Summary receiver");
  const remote = env.clientFor(await env.client.issueAppCredential(app.id, user.id));
  await env.client.shareBot(env.bot.id, app.id, user.id);
  await assert.rejects(remote.runContext(again.id), { status: 404 });
  const conversation = await remote.createConversation(env.bot.id);
  const run = await remote.sendMessage(conversation.id, "Summarize the earlier archive notes visible here.", randomUUID());
  await remote.waitForRun(run.id, undefined, AbortSignal.timeout(45_000));
  assert(!JSON.stringify(env.calls.findLast(call => call.kind === "execution").messages).includes(marker));
  assert.deepEqual((await remote.runContext(run.id)).modelHistory.history ?? [], []);

  const catalog = await env.client.listModels();
  const alternative = process.env.HYPERBOT_BASICS_SECOND_MODEL?.trim()
    || catalog.models.find(model => model.id !== catalog.defaultModelId)?.id;
  assert(alternative && alternative !== catalog.defaultModelId, "A second selectable live model is required for HX-68");
  await env.client.updateBot(env.bot.id, { modelId: alternative });
  let newCalls = env.calls.length;
  const changedModel = await env.finish(await env.send("Continue the earlier archive summary using the same authorized sources."));
  assert.equal((await env.client.runContext(changedModel.id)).model?.id, alternative);
  assert(env.calls.slice(newCalls).some(call => call.kind === "compaction" && call.model === alternative && call.status === 200));

  await env.setContextPolicy("2");
  await env.restart();
  newCalls = env.calls.length;
  const changedPolicy = await env.finish(await env.send("Summarize the earlier archive notes using the current strategy."));
  const rebuilt = await env.client.runContext(changedPolicy.id);
  assert.deepEqual(rebuilt.strategy, { id: original.strategy.id, version: "2" });
  assert.equal(rebuilt.model?.id, alternative);
  assert(env.calls.slice(newCalls).some(call => call.kind === "compaction" && call.model === alternative && call.status === 200));
  assert(rebuilt.fragments.some(fragment => fragment.kind === "summary"));
});

add("HX-69", "identical greetings follow different routes with an attachment", { browser: true }, async env => {
  env.seed(filler(8));
  let releasedAt;
  env.control.fault = async call => {
    if (call.kind === "compaction") {
      await sleep(1_500);
      releasedAt = Date.now();
    }
    return false;
  };
  await env.finish(await env.send(greeting, { ui: true }));
  assert.equal(releasedAt, undefined);
  assert.deepEqual(env.calls.map(call => [call.kind, call.thinking]), [["execution", "disabled"]]);
  await env.page.locator("#attachment-picker").setInputFiles({
    name: "handover.txt", mimeType: "text/plain", buffer: Buffer.from("Handover record RC-1725."),
  });
  await env.page.getByRole("button", { name: "Remove reference handover.txt" }).waitFor();
  const attached = await env.send(greeting, { ui: true });
  await env.finish(attached);
  assert(env.calls.some(call => call.kind === "compaction" && call.status === 200));
  const main = env.calls.findLast(call => call.kind === "execution");
  assert.equal(main.thinking, "enabled");
  assert(main.at >= releasedAt);
  assert.equal(main.input, greeting);
  assert.equal(main.context.input_artifacts[0].name, "handover.txt");
  const continued = await env.finish(await env.send("你好，接着整理上次的交接。", { ui: true }));
  assert.equal(env.calls.findLast(call => call.kind === "execution").input, "你好，接着整理上次的交接。");
  assert.equal((await env.client.runContext(continued.id)).strategy.id, "agent-core-full-compact");
});

add("HX-70", "live opening, approval and reload keep a single final artifact", { browser: true }, async env => {
  await env.client.setBotTool(env.bot.id, "save_text_artifact", true);
  const release = Promise.withResolvers();
  let hold = true;
  env.control.fault = async call => {
    if (hold && call.kind === "execution") await release.promise;
    return false;
  };
  const page = env.page;
  const prompt = "Review and compare the two complete records supplied here: A14 pending, owner Release, awaiting signoff; A15 closed, owner Operations, resolved with check C25. These are all the available inputs for a short two-row report. Save an editable Markdown report as risks.md. Call save_text_artifact with name risks.md, format markdown, and text containing both risk entries. This call creates the approval card. Do not send a final reply until the tool returns.";
  const run = await env.send(prompt, { ui: true });
  const observer = env.secondClient();
  const events = [];
  const eventStream = (async () => {
    for await (const event of observer.events(run.id, 0, AbortSignal.timeout(50_000))) events.push(event);
  })();
  void eventStream.catch(() => {});
  let opening;
  try {
    const preview = page.locator("[data-stream-output]").filter({ hasText: /\S/ });
    await preview.waitFor();
    opening = (await preview.textContent()).trim();
    assert.equal(await preview.count(), 1);
    assert(env.calls.some(call => call.kind === "opening" && call.status === 200));
    await page.context().setOffline(true);
    await sleep(900);
    await page.context().setOffline(false);
  } finally {
    hold = false;
    release.resolve();
  }
  const button = target => target.getByRole("region", { name: "Approval required" }).getByRole("button", { name: "Allow once" });
  await eventually(async () => {
    const current = await env.client.getRun(run.id);
    assert(!["succeeded", "interrupted", "failed", "cancelled"].includes(current.state),
      JSON.stringify({ state: current.state, error: current.error, output: current.output }));
    return (await env.client.listActions(run.id)).find(action => action.toolName === "save_text_artifact");
  });
  await button(page).waitFor();
  await page.context().setOffline(true);
  await sleep(900);
  await page.context().setOffline(false);
  await page.reload();
  await button(page).waitFor();
  const otherPage = await page.context().newPage();
  await otherPage.goto(env.chatUrl);
  await button(otherPage).click();
  await otherPage.close();
  await env.finish(run);
  await eventStream;
  assert(events.length > 0);
  const files = await env.client.listArtifacts(run.id);
  assert.deepEqual(files.map(file => file.name), ["risks.md"]);
  const report = await (await env.client.downloadArtifact(files[0].id)).text();
  assert.match(report, /A14/);
  assert.match(report, /A15/);
  const messages = await env.client.conversationMessages(env.conversation.id);
  assert.equal(messages.filter(message => message.runId === run.id).length, 1);
  assert(!messages.some(message => message.text.trim() === opening));
  await page.getByText("risks.md", { exact: true }).first().waitFor();
});

add("HX-71", "opening failure and model budget preserve the main call", {}, async (env, t) => {
  for (const fault of ["timeout", "rate-limited"]) {
    const start = env.calls.length;
    env.control.fault = async (call, _req, res) => {
      if (call.kind !== "opening") return false;
      call.fault = fault;
      if (fault === "timeout") await sleep(5_000);
      if (!res.destroyed) res.writeHead(429).end();
      return true;
    };
    const run = await env.send(`Compare the release records for the ${fault} scenario. The approved change is Q36. State the approved change in a short complete sentence.`);
    const result = await env.finish(run);
    assert.match(result.output, /Q36/);
    const calls = env.calls.slice(start);
    assert(calls.some(call => call.kind === "opening" && call.fault === fault));
    assert(calls.some(call => call.kind === "execution" && call.status === 200));
    assert(calls.filter(call => call.kind === "opening").length <= 3);
    const usage = await env.client.runUsage(run.id);
    assert(usage.totals.calls >= 2);
  }

  const capped = await setup(t, "HX-71-cap", { cap: 1, capPeriod: "day", browser: true });
  const result = await capped.finish(await capped.send("Compare these supplied release records: Q36 approved, Q37 declined. State the approved change in a short complete sentence using the supplied records. No extra lookup is needed."));
  assert.match(result.output, /Q36/);
  assert.deepEqual(capped.calls.map(call => call.kind), ["execution"]);
  assert.equal((await capped.client.runUsage(result.id)).totals.calls, 1);
  const denied = await capped.finish(await capped.send("核对本次发布记录并给出结论。", { ui: true }), "failed");
  assert.equal(denied.error, "model_budget_exceeded");
  assert.equal(denied.output, null);
  assert.equal(capped.calls.length, 1);
  await capped.page.getByText("This task reached a model usage limit.", { exact: false }).waitFor();
  await sleep(1_500);
});

add("HX-72", "strict output and cancellation isolate a delayed reply", { browser: true }, async env => {
  const page = env.page;
  const before = env.calls.length;
  const final = await env.finish(await env.send("Review the following published release record: effective label REL-682. Return only the version label, no explanation.", { ui: true }));
  assert.equal(final.output.trim(), "REL-682");
  assert(!env.calls.slice(before).some(call => call.kind === "opening"));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  env.control.beforePipe = async (call, stream) => {
    if (String(call.input).includes("OLD-298") && call.kind === "execution") {
      assert.equal(call.status, 200);
      if (!stream.readableLength) await once(stream, "readable", { signal: AbortSignal.timeout(15_000) });
      assert(stream.readableLength > 0);
      call.bufferedBytes = stream.readableLength;
      entered.resolve();
      await release.promise;
    }
  };
  const observer = env.secondClient();
  const old = await env.send("Review the staged release OLD-298. Return only its release label.", { ui: true });
  let replacement;
  try {
    await Promise.race([entered.promise, sleep(25_000, undefined, { ref: false }).then(() => assert.fail("Delayed call not received"))]);
    await page.locator(`[data-run-anchor="${old.id}"]`).getByRole("button", { name: "Stop task" }).click();
    await env.finish(old, "cancelled");
    replacement = await env.send(
      "Review the current published label NEW-337. Reply with exactly NEW-337 on the first line and nothing else. No explanation.",
      { ui: true },
    );
  } finally { release.resolve(); }
  const current = await env.finish(replacement);
  // Live models sometimes append commentary; the strict contract is the label on the first line
  // and that cancelled OLD-298 text never lands in the replacement turn.
  const label = value => value.trim().split(/\r?\n+/).find(Boolean);
  assert.equal(label(current.output), "NEW-337");
  assert.equal((await observer.getRun(old.id)).state, "cancelled");
  assert.equal((await observer.getRun(old.id)).output, null);
  assert.equal(label((await observer.getRun(current.id)).output), "NEW-337");
  await page.getByText("NEW-337", { exact: true }).waitFor();
  assert.equal(await page.getByText("OLD-298", { exact: true }).count(), 0);
});

add("HX-73", "recall and apply a buried Bot preference in a new conversation", { browser: true }, async env => {
  const marker = `LARK-${randomUUID().slice(0, 8)}`;
  await env.finish(await env.send(`Remember: The cobalt release brief uses the signature ${marker}.`, { ui: true }));
  for (let i = 0; i < 140; i++) await env.client.addMemory(env.bot.id, `Release archive ${i} uses ordinary filing.`);

  async function check(chatId, ui) {
    const run = await env.finish(await env.send("Sign a cobalt release brief using my saved signature. Return only the signature.", { chatId, ui }));
    assert.equal(run.output.trim(), marker);
    assert((await env.client.runContext(run.id)).memoryRecall.selectedCount > 0);
    const calls = env.sql("SELECT name, status, content FROM tool_calls WHERE run_id = ? AND name = 'search_bot_memory'", run.id);
    assert(calls.some(call => call.status === "complete" && JSON.parse(call.content).matches.some(hit => hit.text.includes(marker))));
  }

  const next = await env.client.createConversation(env.bot.id);
  await env.page.goto(env.chatUrl.replace(env.conversation.id, next.id));
  const before = env.calls.length;
  await check(next.id, true);
  assert(!JSON.stringify(env.calls.slice(before).find(call => call.kind === "execution").messages).includes(marker),
    "The new conversation must recover the signature through active search");
  await env.page.getByText(marker, { exact: true }).waitFor();
  await check((await env.client.createConversation(env.bot.id)).id, false);
});

import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { modelReply, startModelStream } from "../../../tests/support/openai.mjs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { chromium } from "playwright";
import { createApi } from "../../../apps/server/dist/api.js";
import { ComposioProvider, ComposioSdkTransport, readConnectorPolicy } from "../../../apps/server/dist/composio.js";
import { ComputerManager } from "../../../apps/server/dist/computers.js";
import { WorkerRuntime } from "../../../apps/server/dist/runtime.js";
import { Store } from "../../../apps/server/dist/store.js";
import { FeatureSwitches } from "../../../apps/server/dist/features.js";
import { KeywordMemories, RecentTurns } from "../../../packages/core/dist/index.js";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { start } from "../../../tests/support/process.mjs";
import { writePerformanceReport } from "../../../tests/support/performance.mjs";
import { createChatApp } from "../dist/server.js";

const adminToken = "hyperbot-browser-owner-fixture";
const workerToken = "hyperbot-browser-worker-fixture";
const accessKey = "hyperbot-browser-access-fixture";
const output = "test-results/chat";

function tool(id, name, args) {
  return { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] };
}

function fixtureModel(t) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const { messages } = body;
    requests.push(messages);
    const first = messages.find(({ role }) => role === "user")?.content;
    let prompt = first;
    if (typeof first === "string" && first.startsWith("{")) {
      try { prompt = JSON.parse(first).current_request ?? first; } catch { /* plain text */ }
    }
    const system = messages.find(({ role }) => role === "system")?.content ?? "";
    const used = new Set(messages.flatMap(({ tool_calls = [] }) => tool_calls).map(({ id }) => id));
    let text = "可以继续处理。";
    let result;
    if (prompt === "生成一份简报") {
      if (!used.has("format")) result = tool("format", "ask_user", { question: "需要哪种文件格式？", options: ["Markdown", "纯文本"] });
      else if (!used.has("save")) result = tool("save", "save_text_artifact", { name: "团队简报.md", text: "# 团队简报\n已完成。\n", format: "markdown" });
      else text = "简报已交付。";
    } else if (prompt === "发起群聊接力") {
      text = system.includes("Quill") ? "Quill 已接手并完成发布。" : "Atlas 已完成第一阶段。";
    } else if (prompt === "写一份晨报") {
      text = system.includes("Quill") ? "工作日晨报已投递。" : "Atlas 已整理晨报资料。";
    } else if (prompt === "打开电脑处理") {
      if (!used.has("takeover")) result = tool("takeover", "computer_request_takeover", { reason: "请在同一个窗口登录测试站点。" });
      else text = "电脑已归还，任务继续完成。";
    }
    const message = result ?? { role: "assistant", content: text };
    modelReply(response, body, message, {
      id: `chatcmpl-${requests.length}`, model: "chat-fixture", usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
    });
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () =>
    resolve({ base: `http://127.0.0.1:${server.address().port}/v1`, requests })));
}

async function addBot(page, name, instruction) {
  await page.getByRole("button", { name: "新建 Bot", exact: true }).first().click();
  const sheet = page.getByRole("dialog", { name: "新建 Bot" });
  await sheet.getByLabel("名称").fill(name);
  await sheet.getByLabel("Bot 指令").fill(instruction);
  await sheet.getByRole("button", { name: "创建并聊天" }).click();
  await sheet.waitFor({ state: "hidden" });
  await page.getByRole("heading", { name, exact: true, level: 1 }).waitFor();
}

async function message(page, text) {
  await page.getByRole("textbox", { name: "消息" }).fill(text);
  await page.getByRole("button", { name: "发送", exact: false }).click();
}

test("the chat preview updates in place and catches up while PersistentAgent is still answering", { timeout: 38_000 }, async (t) => {
  const sendSecond = Promise.withResolvers();
  const sendOffline = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const model = createServer(async (request, response) => {
    for await (const _ of request) { /* Drain the model request before sending the controlled response. */ }
    const stream = startModelStream(response, { id: "browser-preview", model: "preview-fixture" });
    stream.write({ content: "第一段" });
    await sendSecond.promise;
    stream.write({ content: "，第二段" });
    await sendOffline.promise;
    stream.write({ content: "，断线期间的内容" });
    await finish.promise;
    stream.write({ content: "，完成。" });
    stream.finish();
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    sendSecond.resolve();
    sendOffline.resolve();
    finish.resolve();
    await new Promise((resolve) => model.close(resolve));
  });
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "workers/agent/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_PERSISTENT_AGENT: "1",
    HYPERBOT_MODEL: "preview-fixture", HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`,
    HYPERBOT_MODEL_KEY: "local-fixture",
  }, "Hyperbot worker listening at ");
  const store = new Store(":memory:");
  const base = createApi({
    store, token: adminToken, runtime: new WorkerRuntime(new URL(worker.address), workerToken), persistentAgent: true,
    compressor: new RecentTurns(), memories: store, retriever: new KeywordMemories(),
  });
  t.after(() => base.close());
  const baseUrl = await base.listen({ host: "127.0.0.1", port: 0 });
  const admin = new HyperbotClient(baseUrl, adminToken);
  const user = await admin.createUser("Reader");
  const entry = await admin.createApplication("Preview chat", ["bots"]);
  const credential = await admin.issueAppCredential(entry.id, user.id);
  const client = new HyperbotClient(baseUrl, credential);
  assert((await client.capabilities()).features.includes("persistent-agent"));
  const chat = createChatApp({ baseUrl, accessKey, credential });
  t.after(() => chat.close());
  const website = await chat.listen({ host: "127.0.0.1", port: 0 });
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  try {
    await page.goto(website);
    await page.getByLabel("访问密钥").fill(accessKey);
    await page.getByRole("button", { name: "继续" }).click();
    const lostCreation = Promise.withResolvers();
    await page.route("**/api/bots", async (route) => {
      const receipt = await route.fetch();
      assert(receipt.ok());
      const { id } = await receipt.json();
      await route.abort();
      lostCreation.resolve(id);
    }, { times: 1 });
    await page.getByRole("button", { name: "新建 Bot", exact: true }).first().click();
    const creation = page.getByRole("dialog", { name: "新建 Bot" });
    await creation.getByLabel("名称").fill("Atlas");
    await creation.getByLabel("Bot 指令").fill("Write a multipart answer.");
    await creation.getByRole("button", { name: "创建并聊天" }).click();
    const originalBotId = await lostCreation.promise;
    await page.reload();
    await addBot(page, "Atlas", "Write a multipart answer.");
    const [bot] = await client.listBots();
    assert.deepEqual((await client.listBots()).map(({ id }) => id), [originalBotId]);
    await page.getByRole("textbox", { name: "消息" }).waitFor();
    await message(page, "请分段回复");
    const preview = page.locator("[data-stream-output]");
    await preview.getByText("第一段", { exact: true }).waitFor();
    const firstNode = await preview.elementHandle();
    const [conversation] = await client.listConversations(bot.id);
    const [run] = await client.listRuns(conversation.id);
    assert.equal(run.state, "running");
    const cancel = page.getByRole("button", { name: "停止任务" });
    await cancel.focus();
    sendSecond.resolve();
    await preview.getByText("第一段，第二段", { exact: true }).waitFor();
    assert(await preview.evaluate((node, original) => node === original, firstNode));
    await cancel.and(page.locator(":focus")).waitFor();

    await context.setOffline(true);
    await page.getByText("连接已断开", { exact: true }).waitFor();
    sendOffline.resolve();
    for await (const event of client.events(run.id, 0, AbortSignal.timeout(8_000))) {
      if (event.type === "run.output_changed" && event.change.delta === "，断线期间的内容") break;
    }
    assert.equal(await preview.textContent(), "第一段，第二段");
    await context.setOffline(false);
    await preview.getByText("第一段，第二段，断线期间的内容", { exact: true }).waitFor();
    const resumed = await client.getRun(run.id);
    assert.deepEqual([resumed.state, resumed.output], ["running", null]);

    const expectedCursor = store.eventsAfter(run.id, 0).at(-1).id;
    const returnedPage = await context.newPage();
    const openingCursor = Promise.withResolvers();
    const connect = Promise.withResolvers();
    await returnedPage.route(`**/api/conversations/${conversation.id}/events?*`, async (route) => {
      openingCursor.resolve(Number(new URL(route.request().url()).searchParams.get("cursor")));
      await connect.promise;
      await route.continue();
    });
    try {
      await returnedPage.goto(page.url(), { waitUntil: "domcontentloaded" });
      await returnedPage.locator("[data-stream-output]").getByText("第一段，第二段，断线期间的内容", { exact: true }).waitFor();
      assert.equal(await openingCursor.promise, expectedCursor);
      finish.resolve();
      await client.waitForRun(run.id, undefined, AbortSignal.timeout(8_000));
      connect.resolve();
      for (const tab of [page, returnedPage]) {
        const reply = tab.getByText("第一段，第二段，断线期间的内容，完成。", { exact: true });
        await reply.waitFor();
        assert.equal(await reply.count(), 1);
        await tab.locator("[data-stream-output]").waitFor({ state: "hidden" });
      }
    } finally {
      connect.resolve();
      await returnedPage.close();
    }
  } finally {
    sendSecond.resolve();
    sendOffline.resolve();
    finish.resolve();
  }
});

test("signing out cancels pending desktop input through the chat plugin", { timeout: 12_000 }, async (t) => {
  const entered = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const upstream = createServer(async (request, response) => {
    if (request.url === "/v1/me") return response.writeHead(200, { "content-type": "application/json" }).end('{"id":"user","name":"Tester"}');
    assert.equal(request.url, "/v1/bots/desktop-bot/computer/input");
    const timer = setTimeout(() => response.writeHead(204).end(), 3_000);
    response.on("close", () => { clearTimeout(timer); closed.resolve(!response.writableFinished); });
    request.resume();
    entered.resolve();
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const chat = createChatApp({ baseUrl: `http://127.0.0.1:${upstream.address().port}`, credential: adminToken, accessKey });
  t.after(() => chat.close());
  const origin = await chat.listen({ port: 0, host: "127.0.0.1" });
  const signIn = await fetch(new URL("/api/sign-in", origin), { method: "POST", body: JSON.stringify({ key: accessKey }),
    headers: { origin, "content-type": "application/json" } });
  assert.equal(signIn.status, 204);
  const cookie = signIn.headers.get("set-cookie").split(";", 1)[0];
  const input = fetch(new URL("/api/bots/desktop-bot/computer/input", origin), { method: "POST",
    body: JSON.stringify({ token: "fixture-lease", input: { type: "move", x: 20, y: 30 } }), headers: { origin, cookie, "content-type": "application/json" } });
  await entered.promise;
  assert.equal((await fetch(new URL("/api/sign-out", origin), { method: "POST", headers: { origin, cookie } })).status, 204);
  const response = await input;
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "computer_input_cancelled" });
  assert.equal(await closed.promise, true);
});

test("chat adapts when schedules and Bot memory are disabled separately from webhooks and tools", { timeout: 30_000 }, async (t) => {
  const store = new Store(":memory:", new FeatureSwitches("schedules,bot-memory"));
  const triggerSlug = "GITHUB_COMMIT_EVENT";
  const signingKey = "browser-project-signing-key";
  const verifier = new ComposioSdkTransport("browser-project-fixture");
  const disabledTriggers = [];
  let createdTriggers = 0;
  let remoteRevocationAttempts = 0;
  let authorizationCallback;
  const connector = new ComposioProvider(store, {
    async link(_userId, _authConfigId, callback) {
      authorizationCallback = callback;
      return { url: "https://connect.example.test/browser-authorization", remoteId: "ca_browser_second" };
    },
    async isActive(account) { return account.remoteId === "ca_browser_second"; },
    async createTrigger(account, slug, config) {
      assert.deepEqual([account.remoteId, slug, config], ["ca_browser_github", triggerSlug, { owner: "demo", repo: "updates" }]);
      createdTriggers++;
      return "ti_browser_github";
    },
    async disableTrigger(id) {
      disabledTriggers.push(id);
      if (disabledTriggers.length === 1) throw new Error("Fixture provider is unavailable");
    },
    async disableAccount() {
      if (++remoteRevocationAttempts === 1) throw new Error("remote disconnect unavailable");
    },
    verifyEvent(raw, headers, key) { return verifier.verifyEvent(raw, headers, key); },
  }, readConnectorPolicy(JSON.stringify({ github: { authConfigId: "ac_browser", tools: {}, triggers: [triggerSlug] } })),
  new URL("https://hyperbot.example"), signingKey);
  let firstConnectorAttempt = true;
  const base = createApi({
    token: adminToken, store, connector, memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns(),
    runtime: { async execute({ runId, triggerSource }) {
      if (triggerSource === "composio" && firstConnectorAttempt) {
        firstConnectorAttempt = false;
        throw new Error("connector workflow fixture failed before tools");
      }
      return { protocol: 1, runId, output: "会话仍可运行。" };
    } },
  });
  t.after(() => base.close());
  const address = await base.listen({ port: 0, host: "127.0.0.1" });
  const admin = new HyperbotClient(address, adminToken);
  const user = await admin.createUser("Tester");
  const applicationOrigin = "https://chat.example.test";
  const app = await admin.createApplication("Minimal chat", ["bots", "groups", "connections"], { allowedOrigins: [applicationOrigin] });
  store.connections.saveLink("browser-link", "browser-state", { userId: user.id, appId: app.id },
    "github", "ac_browser", "ca_browser_github", Date.now() + 60_000);
  assert.equal(store.connections.activateLink(store.connections.link("browser-state")), true);
  const credential = await admin.issueAppCredential(app.id, user.id);
  const sdk = new HyperbotClient(address, credential, { origin: applicationOrigin });
  const chat = createChatApp({ baseUrl: address, credential, accessKey, applicationOrigin });
  t.after(() => chat.close());
  const website = await chat.listen({ port: 0, host: "127.0.0.1" });
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(12_000);
  await page.goto(website);
  await page.getByLabel("访问密钥").fill(accessKey);
  await page.getByRole("button", { name: "继续" }).click();
  await addBot(page, "Scout", "Reply to the user.");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Scout的设置" });
  await settings.getByRole("heading", { name: "工具" }).waitFor();
  assert.equal(await settings.getByRole("heading", { name: "Bot 记忆" }).count(), 0);
  await settings.getByLabel("显示名称").fill("Field Scout");
  await settings.getByLabel("角色指令").fill("Reply to the user and include the requested format.");
  await settings.getByLabel("上传头像").setInputFiles({ name: "scout.png", mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNwN1/1HwAEGQIobSx3vgAAAABJRU5ErkJggg==", "base64") });
  await settings.getByRole("button", { name: "保存资料" }).click();
  await page.getByRole("dialog", { name: "Field Scout的设置" }).getByRole("button", { name: "关闭" }).click();
  await page.getByRole("heading", { name: "Field Scout", level: 1 }).waitFor();
  await page.waitForFunction(() => document.querySelector(".workspace-name .avatar img")?.naturalWidth === 96);
  const [scout] = await sdk.listBots();
  const [conversation] = await sdk.listConversations(scout.id);
  const alternate = await sdk.createConversation(scout.id);
  const seeds = await Promise.all([
    sdk.sendMessage(conversation.id, "客户工单整理", randomUUID()),
    sdk.sendMessage(alternate.id, "发布备忘整理", randomUUID()),
  ]);
  await Promise.all(seeds.map(({ id }) => sdk.waitForRun(id, undefined, AbortSignal.timeout(5_000))));
  await page.getByRole("button", { name: "自动化" }).click();
  const automations = page.getByRole("dialog", { name: "自动化" });
  await automations.getByRole("heading", { name: "Webhook" }).waitFor();
  assert.equal(await automations.getByRole("heading", { name: "定时任务" }).count(), 0);
  await automations.getByText("新建 Webhook", { exact: true }).click();
  const hookForm = automations.locator("#new-hook");
  await hookForm.getByLabel("名称", { exact: true }).fill("私聊通知");
  await hookForm.getByLabel("执行 Bot").selectOption({ label: "Field Scout" });
  const destinations = hookForm.getByLabel("投递到");
  await destinations.selectOption({ label: "私聊 · 客户工单整理 · " + conversation.id.slice(0, 8) });
  assert.match(await destinations.locator(`option[value="private:${alternate.id}"]`).textContent(), /发布备忘整理/);
  await hookForm.getByLabel("任务指令").fill("处理自动化通知");
  assert.equal(await hookForm.getByLabel("鉴权方式").inputValue(), "bearer");
  const webhookList = "**/api/webhooks";
  let failNextWebhookList = true;
  await page.route(webhookList, (route) => {
    if (route.request().method() !== "GET" || !failNextWebhookList) return route.continue();
    failNextWebhookList = false;
    return route.fulfill({ status: 502, json: { error: "hyperbot_unavailable" } });
  });
  await hookForm.getByRole("button", { name: "创建 Webhook" }).click();
  const secret = await automations.getByLabel("访问令牌，仅显示一次").inputValue();
  const path = await automations.getByLabel("接收路径").inputValue();
  await automations.getByText("凭据已签发。暂时无法刷新规则列表。", { exact: true }).waitFor();
  await automations.getByRole("button", { name: "刷新自动化列表", exact: true }).click();
  await automations.getByText("私聊通知", { exact: true }).waitFor();
  assert.equal((await automations.getByLabel("访问令牌，仅显示一次").inputValue()) === secret, true);
  const [rule] = await sdk.listWebhooks();
  assert.deepEqual([rule.conversationId, rule.authentication], [conversation.id, "bearer"]);
  await automations.getByRole("button", { name: "关闭" }).click();
  const eventId = "fixture-private-event";
  function deliver(key) {
    return fetch(new URL(path, address), {
      method: "POST", body: "{}", headers: { "content-type": "application/json", "x-hyperbot-event-id": eventId,
        authorization: `Bearer ${key}` },
    });
  }
  const response = await deliver(secret);
  assert.equal(response.status, 202);
  const receipt = await response.json();
  await sdk.waitForRun(receipt.runId, undefined, AbortSignal.timeout(5_000));
  await page.getByText("Webhook · 私聊通知", { exact: true }).waitFor();
  await page.reload();
  const picker = page.getByLabel("私聊历史");
  await picker.selectOption(alternate.id);
  await page.waitForURL("**/#bot/" + scout.id + "/" + alternate.id);
  await page.getByText("发布备忘整理", { exact: true }).waitFor();
  await page.getByRole("button", { name: "自动化" }).click();
  const ruleRow = automations.getByRole("listitem").filter({ hasText: "私聊通知" });
  await ruleRow.getByText(/私聊 · 客户工单整理/).waitFor();
  await ruleRow.getByRole("button", { name: "打开投递私聊", exact: true }).click();
  await page.waitForURL("**/#bot/" + scout.id + "/" + conversation.id);
  await page.getByText("Webhook · 私聊通知", { exact: true }).waitFor();
  await page.getByRole("button", { name: "自动化" }).click();
  await ruleRow.getByText(/^最近结果 · 完成 ·/).waitFor();
  await automations.getByRole("button", { name: "运行记录", exact: true }).click();
  await automations.getByText(eventId, { exact: true }).waitFor();
  await automations.getByText("轮换访问令牌", { exact: true }).click();
  let firstRotation;
  await page.route(`**/api/webhooks/${rule.id}/rotate-secret`, async (route) => {
    firstRotation = route.request().postDataJSON();
    assert.match(firstRotation.replacement, /^[a-f0-9]{64}$/);
    assert.equal((await route.fetch()).status(), 200);
    await route.abort();
  }, { times: 1 });
  await automations.getByRole("button", { name: "轮换并停用旧密钥" }).click();
  await automations.getByText("连接中断。恢复网络后可以重试。", { exact: true }).waitFor();
  await page.route(`**/api/webhooks/${rule.id}/rotate-secret`, async (route) => {
    assert.deepEqual(route.request().postDataJSON(), firstRotation);
    await route.continue();
  }, { times: 1 });
  failNextWebhookList = true;
  await automations.getByRole("button", { name: "轮换并停用旧密钥" }).click();
  await automations.getByRole("heading", { name: "Webhook 密钥已轮换" }).waitFor();
  const rotated = await automations.getByLabel("访问令牌，仅显示一次").inputValue();
  assert.notEqual(rotated, secret);
  assert.equal(rotated, firstRotation.replacement);
  await automations.getByText("凭据已签发。暂时无法刷新规则列表。", { exact: true }).waitFor();
  await automations.getByRole("button", { name: "刷新自动化列表", exact: true }).click();
  await automations.getByText("凭据已签发。暂时无法刷新规则列表。", { exact: true }).waitFor({ state: "hidden" });
  assert.equal((await automations.getByLabel("访问令牌，仅显示一次").inputValue()) === rotated, true);
  await page.unroute(webhookList);
  assert.equal((await deliver(secret)).status, 401);
  assert.deepEqual(await (await deliver(rotated)).json(), { runId: receipt.runId, duplicate: true });
  await automations.getByRole("button", { name: "关闭" }).click();
  await page.locator("[data-webhook-receipt] input").first().waitFor({ state: "detached" });

  await page.getByRole("button", { name: "自动化" }).click();
  await automations.getByText("新建 Webhook", { exact: true }).click();
  await hookForm.getByLabel("名称", { exact: true }).fill("恢复通知");
  await hookForm.getByLabel("执行 Bot").selectOption({ label: "Field Scout" });
  await hookForm.getByLabel("任务指令").fill("处理恢复通知");
  const lostWebhook = Promise.withResolvers();
  await page.route(webhookList, async (route) => {
    const accepted = await route.fetch();
    assert(accepted.ok());
    const { rule } = await accepted.json();
    await route.abort();
    lostWebhook.resolve(rule);
  }, { times: 1 });
  await hookForm.getByRole("button", { name: "创建 Webhook" }).click();
  const recoveredRule = await lostWebhook.promise;
  await hookForm.getByRole("button", { name: "创建 Webhook" }).click();
  await automations.getByRole("heading", { name: "已找回 Webhook" }).waitFor();
  assert.equal(await automations.getByLabel("接收路径").inputValue(), `/v1/hooks/${recoveredRule.id}`);
  assert.equal(await automations.getByLabel("访问令牌，仅显示一次").count(), 0);
  assert.deepEqual((await sdk.listWebhooks()).filter(({ name }) => name === recoveredRule.name), [recoveredRule]);
  const recoveredRow = automations.getByRole("listitem").filter({ hasText: recoveredRule.name });
  await recoveredRow.getByText("轮换访问令牌", { exact: true }).click();
  await recoveredRow.getByRole("button", { name: "轮换并停用旧密钥" }).click();
  await automations.getByRole("heading", { name: "Webhook 密钥已轮换" }).waitFor();
  assert.match(await automations.getByLabel("访问令牌，仅显示一次").inputValue(), /^[a-f0-9]{64}$/);
  await automations.getByRole("button", { name: "关闭" }).click();

  const dispatchPath = `**/api/conversations/${conversation.id}/dispatch`;
  await page.route(dispatchPath, async (route) => {
    const accepted = await route.fetch();
    assert.equal(accepted.ok(), true);
    await route.abort();
  }, { times: 1 });
  await message(page, "继续私聊");
  await page.getByText("连接中断。恢复网络后可以重试。", { exact: true }).waitFor();
  const originalTurn = (await sdk.listRuns(conversation.id)).find(({ input }) => input === "继续私聊");
  assert(originalTurn);
  await page.reload();
  await page.getByText("继续私聊", { exact: true }).waitFor();
  const replayed = page.waitForResponse((response) => response.url().endsWith(`/conversations/${conversation.id}/dispatch`));
  await message(page, "继续私聊");
  const { runs: replayedRuns } = await (await replayed).json();
  assert.deepEqual(replayedRuns.map(({ id }) => id), [originalTurn.id]);
  assert.equal((await sdk.conversationMessages(conversation.id)).filter(({ text }) => text === "继续私聊").length, 1);
  await page.getByText("会话仍可运行。", { exact: true }).nth(1).waitFor();
  await page.waitForFunction(() => document.querySelector("#message-text")?.value === "");
  const nextReceipt = page.waitForResponse((response) => response.url().endsWith(`/conversations/${conversation.id}/dispatch`));
  await message(page, "继续私聊");
  assert.notEqual((await (await nextReceipt).json()).runs[0].id, originalTurn.id);
  await page.getByRole("button", { name: "自动化" }).click();
  await automations.getByText("订阅应用事件", { exact: true }).click();
  const triggerForm = automations.locator("#new-trigger");
  const [account] = await sdk.listConnections();
  await triggerForm.getByLabel("授权账号").selectOption(account.id);
  await triggerForm.getByLabel("事件类型").selectOption(triggerSlug);
  await triggerForm.getByLabel("事件配置（JSON）").fill('{"owner":"demo","repo":"updates"}');
  await triggerForm.getByLabel("名称", { exact: true }).fill("提交提醒");
  await triggerForm.getByLabel("执行 Bot").selectOption({ label: "Field Scout" });
  await triggerForm.getByLabel("任务指令").fill("汇总本次提交。");
  const lostTrigger = Promise.withResolvers();
  await page.route("**/api/connector-triggers", async (route) => {
    const response = await route.fetch();
    assert(response.ok());
    const rule = await response.json();
    await route.abort();
    lostTrigger.resolve(rule);
  }, { times: 1 });
  await triggerForm.getByRole("button", { name: "订阅事件" }).click();
  const committedTrigger = await lostTrigger.promise;
  await triggerForm.getByRole("button", { name: "订阅事件" }).click();
  const triggerRow = automations.getByRole("listitem").filter({ hasText: "提交提醒" });
  await triggerRow.getByText(triggerSlug, { exact: true }).waitFor();
  const [trigger] = await sdk.listConnectorTriggers();
  assert.deepEqual(await sdk.listConnectorTriggers(), [committedTrigger]);
  assert.equal(createdTriggers, 1);
  assert.deepEqual([trigger.conversationId, trigger.trigger], [null, triggerSlug]);
  await triggerRow.getByRole("button", { name: "运行记录" }).click();
  await triggerRow.getByText("还没有运行记录。", { exact: true }).waitFor();
  const externalId = "msg_browser_commit";
  async function sendCommit(id) {
    const raw = JSON.stringify({
      id: id, type: "composio.trigger.message", timestamp: new Date().toISOString(), data: { message: "Updates" },
      metadata: { log_id: "log_browser", trigger_slug: triggerSlug, trigger_id: "ti_browser_github",
        connected_account_id: "ca_browser_github", auth_config_id: "ac_browser", user_id: user.id },
    });
    const sentAt = String(Math.floor(Date.now() / 1000));
    const signed = createHmac("sha256", signingKey).update(`${id}.${sentAt}.${raw}`).digest("base64");
    const eventResponse = await fetch(new URL("/v1/hooks/composio", address), { method: "POST", body: raw, headers: {
      "content-type": "application/json", "webhook-id": id, "webhook-timestamp": sentAt,
      "webhook-signature": `v1,${signed}`, "x-composio-webhook-version": "V3",
    } });
    assert.equal(eventResponse.status, 202);
    return eventResponse.json();
  }
  const { runId } = await sendCommit(externalId);
  assert.equal((await sdk.waitForRun(runId, undefined, AbortSignal.timeout(5_000))).state, "failed");
  await automations.getByRole("button", { name: "关闭" }).click();
  await page.getByRole("button", { name: "自动化" }).click();
  await triggerRow.getByText(/^最近结果 · 执行失败 ·/).waitFor();
  for (let index = 1; index <= 11; index++) await sendCommit("msg_newer_commit_" + index);
  await triggerRow.getByRole("button", { name: "运行记录" }).click();
  await triggerRow.getByText("msg_newer_commit_11", { exact: true }).waitFor();
  assert.equal(await triggerRow.getByRole("button", { name: "打开任务" }).count(), 10);
  assert.equal(await triggerRow.getByText(externalId, { exact: true }).count(), 0);
  await triggerRow.getByRole("button", { name: "显示更多", exact: true }).press("Enter");
  const older = triggerRow.locator(".history p").filter({ hasText: externalId });
  await older.getByText("执行器返回失败。", { exact: true }).waitFor();
  assert.equal(await triggerRow.getByRole("button", { name: "打开任务" }).count(), 12);
  assert.match(await page.locator(":focus").textContent(), /msg_newer_commit_1\b/);
  await page.route("**/api/runs/" + runId + "/retry-automation", async (route) => {
    const response = await route.fetch();
    assert.equal(response.ok(), true);
    await sendCommit("msg_newer_commit_12");
    await route.fulfill({ response });
  }, { times: 1 });
  await older.getByRole("button", { name: "重试任务" }).click();
  await older.getByRole("button", { name: "重试任务" }).waitFor({ state: "hidden" });
  const openRetried = older.getByRole("button", { name: "打开任务" });
  await openRetried.waitFor();
  assert.equal(await triggerRow.getByRole("button", { name: "打开任务" }).count(), 13);
  assert.equal(await openRetried.evaluate((element) => document.activeElement === element), true);
  assert.equal((await sdk.waitForRun(runId, undefined, AbortSignal.timeout(5_000))).attempt, 1);
  assert.deepEqual((await sdk.connectorTriggerHistory(trigger.id)).filter((entry) => entry.eventId === externalId)
    .map((entry) => [entry.eventId, entry.runId, entry.runState]), [[externalId, runId, "succeeded"]]);
  await openRetried.click();
  const finished = page.getByRole("dialog", { name: "Field Scout", exact: true });
  await finished.getByText("会话仍可运行。", { exact: true }).waitFor();
  await finished.getByRole("button", { name: "关闭" }).click();
  await page.getByRole("button", { name: "自动化" }).click();
  await triggerRow.getByRole("button", { name: "停用" }).click();
  await triggerRow.getByText(/· 停用$/).waitFor();
  await triggerRow.getByText("本地已停用，等待 Composio 确认。", { exact: true }).waitFor();
  await automations.getByRole("button", { name: "关闭" }).click();
  await page.getByRole("button", { name: "自动化" }).click();
  const retryDisable = triggerRow.getByRole("button", { name: "重试远端停用", exact: true });
  await retryDisable.click();
  await retryDisable.waitFor({ state: "hidden" });
  assert.deepEqual(disabledTriggers, ["ti_browser_github", "ti_browser_github"]);

  await automations.getByRole("button", { name: "关闭" }).click();
  await page.getByRole("button", { name: "已连接应用" }).click();
  const connections = page.getByRole("dialog", { name: "已连接应用" });
  await connections.getByRole("button", { name: "撤销账号" }).click();
  await connections.getByText("还没有已授权账号。", { exact: true }).waitFor();
  await connections.getByText("本地访问已撤销，Composio 尚未确认远端撤销。", { exact: true }).waitFor();
  assert.equal((await sdk.listConnections())[0].status, "revoked");
  await connections.getByRole("button", { name: "关闭" }).click();
  await page.getByRole("button", { name: "已连接应用" }).click();
  const retryRevocation = connections.getByRole("button", { name: "重试远端撤销", exact: true });
  await retryRevocation.click();
  await retryRevocation.waitFor({ state: "hidden" });
  await connections.getByText("账号已撤销，远端状态已确认。", { exact: true }).waitFor();
  assert.equal(remoteRevocationAttempts, 2);
  assert.equal((await sdk.listConnections())[0].remoteRevocation, "confirmed");
  await connections.getByRole("button", { name: "获取授权链接", exact: true }).click();
  const authorizeLink = connections.getByRole("link", { name: "打开授权页面", exact: true });
  assert.equal(await authorizeLink.getAttribute("href"), "https://connect.example.test/browser-authorization");
  const refreshLink = connections.getByRole("button", { name: "授权后刷新", exact: true });
  const checkedLink = page.waitForResponse((response) => new URL(response.url()).pathname.startsWith("/api/connections/link/"));
  await refreshLink.click();
  assert.deepEqual(await (await checkedLink).json(), { status: "pending" });
  await connections.getByText("仍在等待授权完成。", { exact: true }).waitFor();
  assert.equal(await authorizeLink.getAttribute("href"), "https://connect.example.test/browser-authorization");
  const callback = new URL(authorizationCallback);
  callback.searchParams.set("status", "success");
  callback.searchParams.set("connected_account_id", "ca_browser_second");
  assert.equal((await fetch(new URL(callback.pathname + callback.search, address))).status, 200);
  await refreshLink.click();
  await connections.getByText("授权完成，账号已连接。", { exact: true }).waitFor();
  await connections.getByRole("button", { name: "撤销账号", exact: true }).waitFor();
  assert.equal(await authorizeLink.count(), 0);
  assert.equal((await sdk.listConnections()).filter(({ status }) => status === "active").length, 1);
  await connections.getByRole("button", { name: "关闭" }).click();

  const shared = await admin.createBot("Shared Scout", "Available in the recipient's app.");
  await admin.shareBot(shared.id, app.id, user.id);
  await page.reload();
  await page.getByRole("button", { name: "Shared Scout", exact: true }).click();
  await page.getByRole("heading", { name: "Shared Scout", exact: true, level: 1 }).waitFor();
  await page.getByText("共享 Bot", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "设置", exact: true }).count(), 0);
  await message(page, "与共享 Bot 开始私聊");
  await page.getByText("会话仍可运行。", { exact: true }).waitFor();
});

test("reference chat uses the base SDK for private chat, replay, approval, group handoff and computer takeover", {
  timeout: 115_000,
}, async (t) => {
  await mkdir(output, { recursive: true });
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined, headless: true });
  const context = await browser.newContext({ viewport: { width: 1320, height: 900 }, acceptDownloads: true });
  await context.tracing.start({ screenshots: true, snapshots: true });
  t.after(async () => {
    try { await context.tracing.stop({ path: join(output, "trace.zip") }); }
    finally { await browser.close(); }
  });
  const remote = await context.newPage();
  await remote.setViewportSize({ width: 1024, height: 768 });
  await remote.setContent(`<html><body style="background:#22354a;color:#e9f0f8;font-family:sans-serif;padding:72px">
    <h1>Desktop Fixture</h1><p>Hyperbot · Test workspace</p><input value="Browser control test">
    <button>Sign in</button></body></html>`);
  const png = await remote.screenshot();
  await remote.close();
  const inputs = [];
  const running = new Set();
  let captureUnavailable = false;
  const backend = {
    width: 1024, height: 768, running: async () => [...running],
    start: async (id) => { running.add(id); }, stop: async (id) => { running.delete(id); },
    snapshot: async () => {
      if (captureUnavailable) throw new Error("Display capture unavailable");
      return png;
    },
    input: async (id, event) => { inputs.push({ id, event }); }, clearClipboard: async () => {},
  };
  const model = await fixtureModel(t);
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "workers/agent/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0",
    HYPERBOT_MODEL: "chat-fixture", HYPERBOT_MODEL_URL: model.base, HYPERBOT_MODEL_KEY: "local-fixture",
    HYPERBOT_MODEL_ACCEPTS_IMAGES: "1",
  }, "Hyperbot worker listening at ");
  const store = new Store(":memory:", undefined, {
    id: "chat-publisher", version: "1",
    publish(publication, commit) {
      if (publication.kind === "message" && publication.delivery.attempts === 0
        && ["Quill 已接手并完成发布。", "工作日晨报已投递。"].includes(publication.text)) {
        throw new Error("First handoff delivery unavailable");
      }
      if (publication.kind === "artifact" && publication.delivery.attempts === 0) {
        throw new Error("First file delivery unavailable");
      }
      return commit();
    },
  });
  const base = createApi({
    store, token: adminToken, runtime: new WorkerRuntime(new URL(worker.address), workerToken),
    compressor: new RecentTurns(), memories: store, retriever: new KeywordMemories(), computers: new ComputerManager(store, backend),
  });
  t.after(() => base.close());
  const baseUrl = await base.listen({ host: "127.0.0.1", port: 0 });
  const admin = new HyperbotClient(baseUrl, adminToken);
  const user = await admin.createUser("Alice");
  const other = await admin.createUser("Bob");
  const service = await admin.createServicePrincipal("Report service", user.id);
  const appEntry = await admin.createApplication("Reference chat", ["bots", "groups", "computers"]);
  const credential = await admin.issueAppCredential(appEntry.id, user.id);
  const userClient = new HyperbotClient(baseUrl, credential);
  const peerRegistration = await admin.createAppCredential(appEntry.id, other.id, "Browser session fixture");
  const peerCredential = peerRegistration.token;
  const peerClient = new HyperbotClient(baseUrl, await admin.issueAppCredential(appEntry.id, other.id));
  const peerKey = "hyperbot-browser-peer-access-fixture";
  const serviceCredential = await admin.issueAppCredential(appEntry.id, service.id);
  const serviceClient = new HyperbotClient(baseUrl, serviceCredential);
  const serviceChat = createChatApp({ baseUrl, accessKey, credential: serviceCredential });
  t.after(() => serviceChat.close());
  const serviceWebsite = await serviceChat.listen({ host: "127.0.0.1", port: 0 });
  const accountDirectory = await mkdtemp(join(tmpdir(), "hyperbot-chat-accounts-"));
  t.after(() => rm(accountDirectory, { recursive: true, force: true }));
  const accountFile = join(accountDirectory, "accounts.json");
  await writeFile(accountFile, JSON.stringify([{ credential, accessKey }, { credential: peerCredential, accessKey: peerKey }]), { mode: 0o600 });
  const chat = await start(t, process.execPath, "apps/chat/dist/main.js", {
    HYPERBOT_CHAT_PORT: "0", HYPERBOT_API_URL: baseUrl, HYPERBOT_CHAT_ACCOUNTS_FILE: accountFile,
    HYPERBOT_CHAT_CREDENTIAL: "", HYPERBOT_CHAT_ACCESS_KEY: "", HYPERBOT_CHAT_ORIGIN: "",
  }, "Hyperbot Chat listening at ");
  const website = chat.address;
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.setDefaultTimeout(12_000);

  assert.equal((await page.request.get(`${website}/api/overview`)).status(), 401);
  assert.equal((await page.request.post(`${website}/api/sign-in`, { data: { key: accessKey } })).status(), 403);
  const serviceLogin = await page.request.post(`${serviceWebsite}/api/sign-in`, {
    headers: { origin: serviceWebsite }, data: { key: accessKey },
  });
  assert.equal(serviceLogin.status(), 403);
  assert.deepEqual(await serviceLogin.json(), { error: "human_session_required" });
  assert.equal(serviceLogin.headers()["set-cookie"], undefined);
  await page.goto(website);
  await page.getByLabel("访问密钥").fill(accessKey);
  await page.getByRole("button", { name: "继续" }).click();
  await page.getByRole("heading", { name: "开始一段对话" }).waitFor();
  assert(!String(await page.content()).includes(credential));

  await addBot(page, "Atlas", "You are Atlas. Collect and verify input.");
  const atlas = (await userClient.listBots()).find(({ name }) => name === "Atlas");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Atlas的设置" });
  for (const toolName of ["向用户提问", "交付文本文件", "请求人工接管"]) {
    await settings.getByRole("checkbox", { name: new RegExp(toolName) }).check();
  }
  await settings.getByLabel("新记忆").fill("先列出摘要");
  await settings.getByRole("button", { name: "保存记忆" }).click();
  await settings.getByText("先列出摘要", { exact: true }).waitFor();
  await settings.getByRole("button", { name: "编辑", exact: true }).click();
  await settings.getByLabel("编辑记忆").fill("先列出关键结论");
  await settings.getByLabel("可见范围").selectOption("shared");
  await settings.getByLabel("标签（逗号分隔）").fill("摘要，写作");
  await settings.getByRole("button", { name: "保存修改" }).click();
  await settings.getByText("先列出关键结论", { exact: true }).waitFor();
  await settings.getByText("Bot 所在群可用 · 摘要 · 写作", { exact: true }).waitFor();
  const [note] = await userClient.listMemories(atlas.id);
  await assert.rejects(peerClient.memoryHistory(atlas.id, note.id), { status: 404 });
  const revised = await userClient.updateMemory(atlas.id, note.id, { text: "先给出结论和来源", expectedVersion: note.version });
  await settings.getByRole("button", { name: "删除", exact: true }).click();
  await settings.getByText(revised.text, { exact: true }).waitFor();
  await settings.getByText("这条记忆已在别处更新。请核对最新内容后再试。", { exact: true }).waitFor();
  assert.equal((await userClient.listMemories(atlas.id))[0]?.version, revised.version);
  await settings.getByRole("button", { name: "修改记录", exact: true }).click();
  await settings.getByText("创建 · 手动管理", { exact: true }).waitFor();
  assert.equal(await settings.getByText("修改 · 手动管理", { exact: true }).count(), 2);
  await settings.getByRole("button", { name: "删除", exact: true }).click();
  await settings.getByText("还没有保存的记忆。", { exact: true }).waitFor();
  await settings.getByRole("button", { name: "关闭" }).click();
  await message(page, "生成一份简报");
  await page.getByRole("region", { name: "需要你的回答" }).waitFor();
  const questionVisibleAt = Date.now();
  await page.screenshot({ path: join(output, "desktop-question.png") });
  const conversation = (await userClient.listConversations(atlas.id))[0];
  const [run] = await userClient.listRuns(conversation.id);
  let questionPersistedAt;
  for await (const event of userClient.events(run.id, 0, AbortSignal.timeout(10_000))) {
    if (event.type === "action.required") {
      questionPersistedAt = Date.parse(event.at);
      break;
    }
  }
  assert(Number.isFinite(questionPersistedAt) && questionVisibleAt >= questionPersistedAt);
  await page.reload();
  await page.getByText("需要哪种文件格式？", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Markdown", exact: true }).click();
  const approval = page.getByRole("region", { name: "请求确认" });
  await approval.getByRole("button", { name: "允许这一次" }).waitFor();
  await page.screenshot({ path: join(output, "desktop-approval.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await approval.getByRole("button", { name: "允许这一次" }).evaluate((button) => button.scrollIntoView({ block: "nearest" }));
  await page.screenshot({ path: join(output, "mobile-approval.png") });
  await page.setViewportSize({ width: 1320, height: 900 });

  // Resolve from a second SDK client while the UI stream is offline.
  await context.setOffline(true);
  await page.getByText("连接已断开", { exact: true }).waitFor();
  const [waiting] = await userClient.listActions(run.id);
  assert.equal(waiting.kind, "approval");
  await userClient.resolveAction(waiting.id, { decision: "approve" });
  await userClient.waitForRun(run.id, undefined, AbortSignal.timeout(10_000));
  const snapshotPath = `**/api/conversations/${conversation.id}/runs`;
  const failedSnapshot = Promise.withResolvers();
  await page.route(snapshotPath, async (route) => {
    await route.abort();
    failedSnapshot.resolve();
  });
  await context.setOffline(false);
  await failedSnapshot.promise;
  assert.equal(await page.getByText("简报已交付。", { exact: true }).count(), 0);
  // The terminal event has already advanced the stream cursor, but its snapshot could not load.
  await context.setOffline(true);
  await page.getByText("连接已断开", { exact: true }).waitFor();
  await page.unroute(snapshotPath);
  const eventsPath = `**/api/conversations/${conversation.id}/events?*`;
  const reconnectCursors = [];
  await page.route(eventsPath, async (route) => {
    reconnectCursors.push(new URL(route.request().url()).searchParams.get("cursor"));
    if (reconnectCursors.length === 1) {
      await route.fulfill({ status: 502, contentType: "text/plain", body: "temporary gateway failure" });
    } else {
      await route.continue();
    }
  });
  const reconnectStarted = performance.now();
  await context.setOffline(false);
  await page.getByText("简报已交付。", { exact: true }).waitFor({ timeout: 35_000 });
  const reconnectMs = Math.round(performance.now() - reconnectStarted);
  assert(reconnectCursors.length >= 2);
  assert(Number(reconnectCursors[0]) > 0);
  assert.equal(reconnectCursors[1], reconnectCursors[0]);
  await page.unroute(eventsPath);
  assert.equal(await page.getByText("生成一份简报", { exact: true }).count(), 1);
  assert.equal(await page.getByText("简报已交付。", { exact: true }).count(), 1);
  const download = page.waitForEvent("download");
  await page.getByRole("link", { name: /团队简报/ }).click();
  const file = await download;
  assert.equal(file.suggestedFilename(), "团队简报.md");
  assert.equal(await readFile(await file.path(), "utf8"), "# 团队简报\n已完成。\n");
  const recalled = await userClient.sendMessage(conversation.id, "记住：交付前核对来源", randomUUID());
  assert.equal((await userClient.waitForRun(recalled.id, undefined, AbortSignal.timeout(8_000))).output, "已存为我的私有记忆。");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await settings.getByRole("button", { name: "修改记录", exact: true }).click();
  await settings.getByText("创建 · 私聊指令", { exact: true }).waitFor();
  await settings.getByRole("button", { name: "打开来源任务", exact: true }).click();
  const sourceTurn = page.locator(`[data-run-anchor="${recalled.id}"]`);
  await settings.waitFor({ state: "hidden" });
  await sourceTurn.getByText("记住：交付前核对来源", { exact: true }).waitFor();
  await sourceTurn.and(page.locator(":focus")).waitFor();
  const [traced] = await userClient.listMemories(atlas.id);
  await userClient.deleteMemory(atlas.id, traced.id, traced.version);
  await writePerformanceReport(join(output, "performance.json"), {
    browser: browser.version(), persistedQuestionToVisibleMs: questionVisibleAt - questionPersistedAt,
    gatewayRecoveryToVisibleFinalResultMs: reconnectMs,
  });

  const priorReply = page.locator(".message-content").filter({ has: page.getByText("简报已交付。", { exact: true }) });
  await priorReply.getByRole("button", { name: "引用消息", exact: true }).click();
  const composer = page.locator("#composer");
  await composer.getByText("简报已交付。", { exact: true }).waitFor();
  await composer.getByRole("button", { name: "移除消息引用" }).click();
  assert.equal(await composer.getByText("简报已交付。", { exact: true }).count(), 0);
  await priorReply.getByRole("button", { name: "引用消息", exact: true }).click();
  await message(page, "请记录这条回复");
  await page.getByRole("button", { name: "跳到引用消息" }).click();
  await page.waitForFunction(() => document.activeElement?.querySelector(".message-text")?.textContent === "简报已交付。");
  await page.reload();
  await page.getByRole("button", { name: "跳到引用消息" }).waitFor();
  assert(model.requests.some((history) => history.some(({ content }) => {
    if (typeof content !== "string" || !content.startsWith("{")) return false;
    const input = JSON.parse(content);
    return input.current_request === "请记录这条回复" && input.quoted_message?.text === "简报已交付。";
  })));

  await addBot(page, "Quill", "You are Quill. Deliver the handoff.");
  await page.getByRole("button", { name: "新建群聊" }).click();
  const groupForm = page.getByRole("dialog", { name: "新建群聊" });
  await groupForm.getByLabel("名称").fill("简报小组");
  await groupForm.getByRole("button", { name: "创建群聊" }).click();
  const members = page.getByRole("dialog", { name: "群成员" });
  for (const name of ["Atlas", "Quill"]) {
    await members.getByLabel("添加 Bot").selectOption({ label: name });
    await members.locator("#add-bot").getByRole("button", { name: "添加" }).click();
    await members.getByRole("button", { name: `移除 ${name}` }).waitFor();
  }
  await members.getByLabel("真人或服务主体 ID").fill(other.id);
  await members.locator("#add-human").getByRole("button", { name: "添加" }).click();
  await members.getByRole("button", { name: "移除 Bob" }).waitFor();
  await members.getByLabel("真人或服务主体 ID").fill(service.id);
  await members.locator("#add-human").getByRole("button", { name: "添加" }).click();
  await members.getByRole("listitem").filter({ hasText: "Report service" }).getByText("服务主体", { exact: true }).waitFor();
  await members.getByRole("button", { name: "关闭" }).click();
  const [serviceGroup] = await serviceClient.listGroups();
  await serviceClient.postGroupMessage(serviceGroup.id, { input: "测试服务身份的消息" }, "service-source");
  const serviceMessage = page.locator("article").filter({ hasText: "测试服务身份的消息" });
  await serviceMessage.getByText("服务主体", { exact: true }).waitFor();

  const peerBrowser = await browser.newContext();
  try {
    const peerPage = await peerBrowser.newPage();
    await peerPage.goto(website);
    await peerPage.getByLabel("访问密钥").fill(peerKey);
    await peerPage.getByRole("button", { name: "继续" }).click();
    await peerPage.getByRole("heading", { name: "简报小组", exact: true, level: 1 }).waitFor();
    const overview = await (await peerPage.request.get(`${website}/api/overview`)).json();
    assert.deepEqual([overview.user.id, overview.bots], [other.id, []]);
    assert.equal((await peerPage.request.get(`${website}/api/bots/${atlas.id}/conversations`)).status(), 404);
    await message(peerPage, "Bob 从同一个聊天插件发来的消息");
    const bobMessage = page.locator("article").filter({ hasText: "Bob 从同一个聊天插件发来的消息" });
    await bobMessage.getByText("Bob", { exact: true }).waitFor();
    const sent = (await peerClient.listGroupMessages(serviceGroup.id)).find(({ text }) => text === "Bob 从同一个聊天插件发来的消息");
    assert.equal(sent.authorId, other.id);
    assert(!String(await peerPage.content()).includes(peerCredential));

    const quill = (await userClient.listBots()).find(({ name }) => name === "Quill");
    await peerPage.getByRole("textbox", { name: "消息" }).press("@");
    const quillMention = peerPage.getByRole("checkbox", { name: "Quill", exact: true });
    await quillMention.check();
    await userClient.removeGroupMember(serviceGroup.id, "bot", quill.id);
    await quillMention.waitFor({ state: "detached" });
    assert.equal(await peerPage.locator("#composer").getByText("@Quill", { exact: true }).count(), 0);
    await userClient.addGroupMember(serviceGroup.id, "bot", quill.id);
    await quillMention.waitFor();
    assert.equal(await quillMention.isChecked(), false);
    await peerPage.getByRole("button", { name: "完成", exact: true }).click();

    const [cookie] = (await peerBrowser.cookies(website)).filter(({ name }) => name === "hyperbot_chat_session");
    assert(cookie.httpOnly);
    const headers = { cookie: `${cookie.name}=${cookie.value}` };
    const { eventCursor } = await peerClient.groupChat(serviceGroup.id);
    const feed = await fetch(`${website}/api/groups/${serviceGroup.id}/events?cursor=${eventCursor}`, { headers, signal: AbortSignal.timeout(6_000) });
    assert.equal(feed.status, 200);
    const reader = feed.body.getReader();
    assert.equal((await reader.read()).done, false);
    await peerPage.getByRole("button", { name: "退出登录" }).click();
    await peerPage.getByRole("heading", { name: "登录聊天" }).waitFor();
    assert.equal((await reader.read()).done, true);
    assert.equal((await fetch(`${website}/api/overview`, { headers })).status, 401);

    await peerPage.getByLabel("访问密钥").fill(peerKey);
    await peerPage.getByRole("button", { name: "继续" }).click();
    await peerPage.getByRole("heading", { name: "简报小组", exact: true, level: 1 }).waitFor();
    await admin.revokeAppCredential(appEntry.id, peerRegistration.credential.id);
    const revoked = await peerPage.request.get(`${website}/api/overview`);
    assert.equal(revoked.status(), 401);
    assert.deepEqual(await revoked.json(), { error: "sign_in_required" });
    assert.equal((await (await page.request.get(`${website}/api/overview`)).json()).user.id, user.id);
  } finally { await peerBrowser.close(); }

  await userClient.createGroup("执行 Bot 未加入的群");
  await page.reload();
  await page.getByRole("button", { name: "自动化" }).click();
  const automations = page.getByRole("dialog", { name: "自动化" });
  await automations.getByText("新建定时任务", { exact: true }).click();
  const scheduleForm = automations.locator("#new-schedule");
  await scheduleForm.getByLabel("名称", { exact: true }).fill("工作日接力");
  await scheduleForm.getByLabel("执行 Bot").selectOption({ label: "Atlas" });
  await scheduleForm.getByLabel("投递到").selectOption({ label: "简报小组" });
  assert.deepEqual(await scheduleForm.getByLabel("投递到").evaluate((select) =>
    [...select.options].filter(({ value }) => value.startsWith("group:")).map(({ text }) => text)), ["简报小组"]);
  await scheduleForm.getByLabel("接手 Bot").selectOption({ label: "Quill" });
  await scheduleForm.getByLabel("任务指令").fill("写一份晨报");
  await scheduleForm.getByLabel("开始时间").fill("2099-12-29T08:00");
  await scheduleForm.getByLabel("重复").selectOption("weekdays");
  const lostSchedule = Promise.withResolvers();
  await page.route("**/api/schedules", async (route) => {
    const response = await route.fetch();
    assert(response.ok());
    const created = await response.json();
    await route.abort();
    lostSchedule.resolve(created);
  }, { times: 1 });
  await scheduleForm.getByRole("button", { name: "创建日程" }).click();
  const committedSchedule = await lostSchedule.promise;
  await scheduleForm.getByRole("button", { name: "创建日程" }).click();
  await automations.getByText("工作日接力", { exact: true }).waitFor();
  const schedules = await userClient.listSchedules();
  assert.deepEqual(schedules, [committedSchedule]);
  const [schedule] = schedules;
  assert.equal(schedule.handoffBotId, (await userClient.listBots()).find(({ name }) => name === "Quill").id);
  await automations.getByRole("button", { name: "关闭" }).click();
  const field = page.getByRole("textbox", { name: "消息" });
  await field.focus();
  await field.press("@");
  await page.getByRole("checkbox", { name: "Atlas", exact: true }).check();
  await page.getByRole("button", { name: "完成", exact: true }).click();
  await page.locator("#composer").getByLabel("接手 Bot").selectOption({ label: "Quill" });
  await message(page, "发起群聊接力");
  const pendingReply = page.locator("[data-pending-reply]").getByText("Quill 已接手并完成发布。", { exact: true });
  await pendingReply.waitFor();
  await page.getByText("群聊回复待投递", { exact: true }).waitFor();
  const { id: briefingGroupId } = (await userClient.listGroups()).find(({ name }) => name === "简报小组");
  const { pendingDeliveries: [pendingDelivery] } = await userClient.groupChat(briefingGroupId, undefined, { includePendingDeliveries: true });
  await Promise.all(Array.from({ length: 9 }, async (_, index) => {
    const { runs: [run] } = await userClient.postGroupMessage(briefingGroupId,
      { input: `后续简报任务 ${index}`, mentionedBotIds: [atlas.id] }, randomUUID());
    await userClient.waitForRun(run.id, undefined, AbortSignal.timeout(12_000));
  }));
  const receiptsPath = `**/api/runs/${pendingDelivery.runId}/deliveries`;
  await page.route(receiptsPath, (route) => route.abort());
  try {
    await page.reload();
    await pendingReply.waitFor();
    await page.getByRole("button", { name: "重试投递", exact: true }).click();
    await page.locator("[data-message-id] > .message-text").filter({ hasText: /^Quill 已接手并完成发布。$/ }).waitFor();
    await pendingReply.waitFor({ state: "hidden" });
    assert.equal(await page.getByText("Quill 已接手并完成发布。", { exact: true }).count(), 1);
  } finally { await page.unroute(receiptsPath); }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByText("Quill 已接手并完成发布。", { exact: true }).evaluate((reply) => reply.scrollIntoView({ block: "nearest" }));
  await page.screenshot({ path: join(output, "mobile-handoff.png") });
  await page.setViewportSize({ width: 1320, height: 900 });
  await page.screenshot({ path: join(output, "desktop-handoff.png") });
  await page.reload();
  await page.getByText("Quill 已接手并完成发布。", { exact: true }).waitFor();
  assert.equal(await page.getByText("Quill 已接手并完成发布。", { exact: true }).count(), 1);

  await page.locator("#mentions > summary").click();
  await page.getByRole("checkbox", { name: "Atlas", exact: true }).check();
  await page.getByRole("button", { name: "完成", exact: true }).click();
  await message(page, "打开电脑处理");
  const takeover = page.getByRole("region", { name: "需要接管电脑" });
  await takeover.getByRole("button", { name: "打开电脑并接管" }).click();
  const desktop = page.getByRole("dialog", { name: "Atlas的电脑" });
  await desktop.getByRole("button", { name: "接管电脑", exact: true }).click();
  await desktop.getByRole("img", { name: "Bot 电脑实时画面" }).waitFor();
  captureUnavailable = true;
  await desktop.getByText("当前无法查看桌面画面。", { exact: true }).waitFor();
  assert.equal(await desktop.getByRole("img", { name: "Bot 电脑实时画面" }).count(), 0);
  assert.equal(await desktop.getByRole("textbox", { name: "输入到电脑" }).count(), 0);
  assert.equal(await desktop.getByRole("button", { name: "归还电脑" }).isEnabled(), true);
  assert.equal(inputs.length, 0);

  await context.setOffline(true);
  await desktop.getByText("连接已断开", { exact: true }).waitFor();
  captureUnavailable = false;
  await context.setOffline(false);
  await desktop.getByRole("img", { name: "Bot 电脑实时画面" }).waitFor();
  await desktop.getByRole("textbox", { name: "输入到电脑" }).fill("浏览器验收");
  await desktop.getByRole("button", { name: "输入", exact: true }).click();
  const deadline = AbortSignal.timeout(10_000);
  while (inputs.length === 0) await sleep(80, undefined, { signal: deadline });
  assert.deepEqual(inputs[0].event, { type: "text", text: "浏览器验收" });
  await page.screenshot({ path: join(output, "desktop-computer.png") });
  await desktop.getByRole("button", { name: "关闭" }).click();
  await page.getByRole("button", { name: "Atlas", exact: true }).click();
  await page.getByRole("button", { name: "电脑", exact: true }).click();
  await desktop.getByText("电脑在另一处接管中。", { exact: false }).waitFor();
  assert.equal(await desktop.getByRole("button", { name: "接管电脑", exact: true }).isDisabled(), true);
  assert.equal(await desktop.getByRole("button", { name: "归还电脑" }).count(), 0);
  assert.equal(await desktop.getByRole("textbox", { name: "输入到电脑" }).count(), 0);
  await desktop.getByRole("button", { name: "关闭" }).click();

  await page.getByRole("button", { name: "简报小组", exact: true }).click();
  const pendingTakeover = (await userClient.listActions()).find(({ kind }) => kind === "takeover");
  assert(pendingTakeover);
  await takeover.getByRole("button", { name: "打开电脑并接管" }).click();
  await desktop.getByRole("button", { name: "归还电脑" }).waitFor();

  // A second open tab can request a fresh lease for the same pending action.
  const secondTab = await context.newPage();
  await secondTab.goto(page.url());
  await secondTab.getByRole("region", { name: "需要接管电脑" }).getByRole("button", { name: "打开电脑并接管" }).click();
  await secondTab.getByRole("dialog", { name: "Atlas的电脑" }).getByRole("button", { name: "接管电脑", exact: true }).click();
  await secondTab.getByRole("button", { name: "归还电脑" }).waitFor();
  await desktop.getByRole("button", { name: "接管电脑", exact: true }).waitFor();
  assert.equal(await desktop.getByRole("textbox", { name: "输入到电脑" }).count(), 0);
  await secondTab.close();

  await page.setViewportSize({ width: 390, height: 844 });
  await desktop.getByRole("button", { name: "接管电脑", exact: true }).click();
  await desktop.getByRole("img", { name: "Bot 电脑实时画面" }).waitFor();
  await desktop.getByRole("button", { name: "归还电脑" }).waitFor();
  await page.screenshot({ path: join(output, "mobile-computer.png") });
  await desktop.getByRole("button", { name: "归还电脑" }).click();
  await desktop.waitFor({ state: "hidden" });
  await page.setViewportSize({ width: 1320, height: 900 });
  await page.getByText("电脑已归还，任务继续完成。", { exact: true }).waitFor();
  assert.equal((await userClient.getRun(pendingTakeover.runId)).state, "succeeded");
  assert.equal(inputs.length, 1);
  assert(model.requests.some((history) => JSON.stringify(history).includes("data:image/png;base64,")));

  await page.locator("#mentions > summary").click();
  await page.getByRole("checkbox", { name: "Atlas", exact: true }).check();
  await page.getByRole("button", { name: "完成", exact: true }).click();
  await message(page, "生成一份简报");
  await page.getByRole("button", { name: "Markdown", exact: true }).click();
  await page.getByRole("region", { name: "请求确认" }).getByRole("button", { name: "允许这一次" }).click();
  await page.getByRole("button", { name: "共享到群聊" }).waitFor();
  const group = (await peerClient.listGroups())[0];
  const { runs } = await peerClient.groupChat(group.id);
  const publishedRun = runs.find(({ run }) => run.input === "生成一份简报").run;
  const [unpublished] = await userClient.listArtifacts(publishedRun.id);
  const deliveryApp = await admin.createApplication("Delivery client", ["groups"]);
  const deliveryClient = new HyperbotClient(baseUrl, await admin.issueAppCredential(deliveryApp.id, user.id));
  await assert.rejects(deliveryClient.publishArtifact(unpublished.id), { status: 503, code: "result_delivery_pending" });
  const retryFile = page.getByRole("button", { name: "重试投递 团队简报.md", exact: true });
  await retryFile.waitFor();
  const pendingFile = (await userClient.listResultDeliveries(publishedRun.id)).find(({ artifactId }) => artifactId === unpublished.id);
  assert.equal(pendingFile?.status, "pending");
  await assert.rejects(peerClient.downloadArtifact(unpublished.id), { status: 404 });
  await page.reload();
  await retryFile.click();
  await retryFile.waitFor({ state: "hidden" });
  await page.getByText("已共享", { exact: true }).waitFor();
  const [fileDelivery] = (await userClient.listResultDeliveries(publishedRun.id)).filter(({ artifactId }) => artifactId === unpublished.id);
  assert.deepEqual([fileDelivery.id, fileDelivery.status, fileDelivery.attempts], [pendingFile.id, "published", 2]);
  const [published] = await peerClient.listArtifacts(publishedRun.id);
  assert.equal(published.published, true);
  assert.equal(await (await peerClient.downloadArtifact(published.id)).text(), "# 团队简报\n已完成。\n");
  await page.getByRole("button", { name: "群文件", exact: true }).click();
  const files = page.getByRole("dialog", { name: "群文件" });
  await page.setViewportSize({ width: 390, height: 844 });
  const previewButton = files.getByRole("button", { name: `预览 ${published.name}`, exact: true });
  await page.route(`**/api/artifacts/${published.id}/preview`, (route) =>
    route.fulfill({ status: 502, json: { error: "hyperbot_unavailable" } }), { times: 1 });
  await previewButton.press("Enter");
  const failedPreview = page.getByRole("dialog", { name: "文件预览" });
  await failedPreview.getByText("暂时连不上 Hyperbot 基座，请检查基座是否运行。", { exact: true }).waitFor();
  const recoveryDownload = page.waitForEvent("download");
  await failedPreview.getByRole("link", { name: "下载文件" }).click();
  const recoveredFile = await recoveryDownload;
  assert.equal(recoveredFile.suggestedFilename(), published.name);
  assert.equal(await readFile(await recoveredFile.path(), "utf8"), "# 团队简报\n已完成。\n");
  await failedPreview.getByRole("button", { name: "重试预览" }).press("Enter");
  const preview = page.getByRole("dialog", { name: published.name, exact: true });
  await preview.getByRole("link", { name: "下载文件" }).waitFor();
  assert.equal(await preview.locator("pre").textContent(), "# 团队简报\n已完成。\n");
  assert((await preview.boundingBox()).width <= 390);
  await page.screenshot({ path: join(output, "mobile-artifact-preview.png") });
  await page.keyboard.press("Escape");
  await preview.waitFor({ state: "hidden" });
  await files.waitFor({ state: "visible" });
  assert(await previewButton.evaluate((button) => button === document.activeElement));
  await page.setViewportSize({ width: 1320, height: 900 });
  await files.getByRole("button", { name: `引用 ${published.name}`, exact: true }).click();
  const removeReference = page.getByRole("button", { name: `移除引用 ${published.name}` });
  await removeReference.click();
  const fileMessages = (await peerClient.listGroupMessages(group.id)).filter(({ source, artifacts }) =>
    source === "artifact" && artifacts?.some(({ id }) => id === published.id));
  assert.equal(fileMessages.length, 1);
  const inlineFile = page.locator(`[data-message-id="${fileMessages[0].id}"]`);
  await inlineFile.getByRole("button", { name: `引用 ${published.name}`, exact: true }).press("Enter");
  await removeReference.waitFor();
  assert(await page.locator("#message-text").evaluate((input) => document.activeElement === input));
  await serviceMessage.getByRole("button", { name: "引用消息", exact: true }).click();
  await composer.getByText("测试服务身份的消息", { exact: true }).waitFor();
  await message(page, "请复查这份简报");
  await page.getByText("请复查这份简报", { exact: true }).waitFor();
  const referenced = (await peerClient.listGroupMessages(group.id)).find(({ text }) => text === "请复查这份简报");
  assert.deepEqual(referenced.artifacts.map(({ id }) => id), [published.id]);
  assert.equal(referenced.replyTo.text, "测试服务身份的消息");

  const olderDispatch = await userClient.postGroupMessage(group.id,
    { input: "生成一份简报", mentionedBotIds: [atlas.id] }, randomUUID());
  const [olderRun] = olderDispatch.runs;
  const olderDeadline = AbortSignal.timeout(10_000);
  while (!(await userClient.listActions(olderRun.id)).length) await sleep(40, undefined, { signal: olderDeadline });
  for (let index = 1; index <= 61; index++) {
    const latest = await userClient.postGroupMessage(group.id, { input: `后续闲聊 ${index}` }, randomUUID());
    assert.deepEqual(latest.runs, []);
  }
  assert(!(await userClient.groupChat(group.id)).messages.some(({ id }) => id === olderDispatch.message.id));
  await page.reload();
  await page.getByRole("button", { name: /待我处理\s*1/ }).click();
  await page.getByRole("dialog", { name: "待我处理" }).getByRole("button", { name: "打开任务" }).click();
  const located = page.getByRole("region", { name: "较早的任务消息" });
  await located.locator(`[data-message-id="${olderDispatch.message.id}"]`).waitFor();
  await page.getByText("后续闲聊 61", { exact: true }).waitFor();
  await located.getByRole("button", { name: "Markdown", exact: true }).click();
  await located.getByRole("button", { name: "允许这一次" }).click();
  assert.equal((await userClient.waitForRun(olderRun.id, undefined, AbortSignal.timeout(10_000))).state, "succeeded");
  await located.getByRole("button", { name: "返回最新消息" }).click();
  await located.waitFor({ state: "hidden" });
  await page.getByText("后续闲聊 61", { exact: true }).waitFor();

  const serviceBot = await serviceClient.createBot("Briefing service", "Generate reports.");
  await serviceClient.setBotTool(serviceBot.id, "ask_user", true);
  await serviceClient.setBotTool(serviceBot.id, "save_text_artifact", true);
  const serviceConversation = await serviceClient.createConversation(serviceBot.id);
  const privateRun = await serviceClient.sendMessage(serviceConversation.id, "生成一份简报", "service-briefing");
  const approvalDeadline = AbortSignal.timeout(10_000);
  while (!(await userClient.listActions(privateRun.id)).length) await sleep(40, undefined, { signal: approvalDeadline });
  const inboxBadge = page.getByRole("button", { name: /待我处理\s*1/ });
  await inboxBadge.waitFor();
  await inboxBadge.click();
  await page.getByRole("dialog", { name: "待我处理" }).getByRole("button", { name: "打开任务" }).click();
  const serviceTask = page.getByRole("dialog", { name: "Briefing service" });
  await serviceTask.getByRole("button", { name: "Markdown", exact: true }).click();
  await serviceTask.getByRole("button", { name: "允许这一次" }).click();
  await serviceTask.getByText("简报已交付。", { exact: true }).waitFor();
  await serviceTask.getByRole("link", { name: "团队简报.md" }).waitFor();
  await serviceTask.getByRole("button", { name: "关闭" }).click();
  await inboxBadge.waitFor({ state: "hidden" });

  await serviceClient.setBotTool(serviceBot.id, "computer_request_takeover", true);
  const delegatedDesktopRun = await serviceClient.createRun(serviceBot.id, "打开电脑处理", "service-desktop");
  await inboxBadge.click();
  await page.getByRole("dialog", { name: "待我处理" }).getByRole("button", { name: "打开任务" }).click();
  await serviceTask.getByRole("button", { name: "打开电脑并接管" }).click();
  const delegatedDesktop = page.getByRole("dialog", { name: "Briefing service的电脑" });
  await delegatedDesktop.getByText("接管后可查看桌面画面。", { exact: true }).waitFor();
  await delegatedDesktop.getByRole("button", { name: "接管电脑", exact: true }).click();
  await delegatedDesktop.getByRole("img", { name: "Bot 电脑实时画面" }).waitFor();
  const withoutLease = await page.request.get(`${website}/api/bots/${serviceBot.id}/computer/frame?runId=${delegatedDesktopRun.id}`);
  assert.equal(withoutLease.status(), 409);
  assert.equal((await withoutLease.json()).error, "computer_lease_required");
  captureUnavailable = true;
  try {
    await delegatedDesktop.getByText("当前无法查看桌面画面。", { exact: true }).waitFor();
    await delegatedDesktop.getByRole("button", { name: "归还电脑", exact: true }).click();
    assert.equal((await serviceClient.waitForRun(delegatedDesktopRun.id, undefined, AbortSignal.timeout(10_000))).state, "succeeded");
  } finally { captureUnavailable = false; }
  await delegatedDesktop.waitFor({ state: "hidden" });
  await serviceTask.getByRole("button", { name: "关闭" }).click();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "展开导航" }).waitFor();
  await page.getByRole("button", { name: /成员/ }).click();
  await page.getByText("真人 · 群主", { exact: true }).waitFor();
  await page.screenshot({ path: join(output, "mobile-members.png") });
  await page.getByRole("button", { name: "关闭" }).click();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await page.screenshot({ path: join(output, "mobile-chat.png") });

  await page.setViewportSize({ width: 1320, height: 900 });
  await page.getByRole("button", { name: "自动化" }).click();
  const scheduleRow = automations.locator("li").filter({ hasText: "工作日接力" });
  const runSchedule = scheduleRow.getByRole("button", { name: "立即运行" });
  const scheduleHistory = () => userClient.scheduleHistory(schedule.id);
  const notices = page.locator("#notice");
  let firstReceipt;
  await page.route(`**/api/schedules/${schedule.id}/run`, async (route) => {
    const accepted = await route.fetch();
    assert.equal(accepted.status(), 200);
    firstReceipt = await accepted.json();
    await route.abort();
  }, { times: 1 });
  await runSchedule.click();
  await notices.getByText("连接中断。恢复网络后可以重试。", { exact: true }).waitFor();
  assert(firstReceipt?.runId);
  assert.deepEqual((await scheduleHistory()).map(({ id }) => id), [firstReceipt.id]);

  await page.reload();
  await page.getByRole("button", { name: "自动化" }).click();
  await page.route(`**/api/schedules/${schedule.id}/history`, (route) =>
    route.fulfill({ status: 502, json: { error: "hyperbot_unavailable" } }), { times: 1 });
  await runSchedule.click();
  const openTask = scheduleRow.getByRole("button", { name: "打开任务" });
  await openTask.waitFor();
  assert.equal(await openTask.getAttribute("data-id"), firstReceipt.runId);
  await notices.getByText("本次运行已提交。暂时无法读取运行记录。", { exact: true }).waitFor();
  await scheduleRow.getByRole("button", { name: "运行记录" }).click();
  assert.deepEqual((await scheduleHistory()).map(({ id }) => id), [firstReceipt.id]);

  await runSchedule.click();
  await openTask.nth(1).waitFor();
  const history = await scheduleHistory();
  assert.equal(history.length, 2);
  assert.equal(history[1].id, firstReceipt.id);
  assert.notEqual(history[0].runId, firstReceipt.runId);
  const scheduled = await userClient.waitForRun(history[0].runId, undefined, AbortSignal.timeout(10_000));
  assert.equal(scheduled.state, "succeeded");
  assert.equal((await scheduleHistory())[0].replyDeliveryStatus, "pending");
  await automations.getByRole("button", { name: "关闭" }).click();
  await page.getByRole("button", { name: "自动化" }).click();
  await scheduleRow.getByText(/^最近结果 · 回复待投递 ·/).waitFor();
  await scheduleRow.getByRole("button", { name: "运行记录" }).click();
  const pendingRow = scheduleRow.locator("[data-history-rows] > p").first();
  await pendingRow.getByText(/回复待投递/).waitFor();
  assert.equal(await pendingRow.getByRole("button", { name: "重试任务", exact: true }).count(), 0);
  await pendingRow.getByRole("button", { name: "打开任务" }).click();
  const scheduledChild = page.locator(`[data-run-id="${scheduled.childRunId}"]`);
  await scheduledChild.getByRole("button", { name: "重试投递", exact: true }).click();
  await page.locator("[data-message-id] > .message-text").filter({ hasText: /^工作日晨报已投递。$/ }).waitFor();
  assert.equal((await scheduleHistory())[0].replyDeliveryStatus, "published");
  await page.getByRole("button", { name: "自动化" }).click();
  await scheduleRow.getByText(/^最近结果 · 完成 ·/).waitFor();

  const concurrentBot = await userClient.createBot("Parallel chat", "Reply.");
  const chats = await Promise.all([context.newPage(), context.newPage()]);
  const bothListed = Promise.withResolvers();
  const privatePath = `**/api/bots/${concurrentBot.id}/conversations`;
  let firstLists = 0;
  try {
    for (const tab of chats) {
      await tab.route(privatePath, async (route) => {
        if (route.request().method() !== "GET" || firstLists >= 2) return route.continue();
        const list = await route.fetch();
        assert.deepEqual(await list.json(), []);
        if (++firstLists === 2) bothListed.resolve();
        await bothListed.promise;
        await route.fulfill({ response: list });
      });
    }
    await Promise.all(chats.map((tab) => tab.goto(`${website}/#bot/${concurrentBot.id}`)));
    await Promise.all(chats.map((tab) => tab.getByRole("textbox", { name: "消息", exact: true }).fill("本地草稿")));
    const [initial, ...duplicates] = await userClient.listConversations(concurrentBot.id);
    assert.equal(duplicates.length, 0);
    assert(chats.every((tab) => tab.url().endsWith(`/${initial.id}`)));

    const [tab] = chats;
    await tab.unroute(privatePath);
    let opened;
    await tab.route(privatePath, async (route) => {
      if (route.request().method() !== "POST" || opened) return route.continue();
      const receipt = await route.fetch();
      assert(receipt.ok());
      opened = await receipt.json();
      await route.abort();
    });
    const newChat = tab.getByRole("button", { name: "新会话", exact: true });
    await newChat.click();
    await tab.getByText("连接中断。恢复网络后可以重试。", { exact: true }).waitFor();
    assert(opened?.id);
    await tab.reload();
    await newChat.click();
    await tab.waitForURL(`**/#bot/${concurrentBot.id}/${opened.id}`);
    assert.deepEqual((await userClient.listConversations(concurrentBot.id)).map(({ id }) => id), [opened.id, initial.id]);
    await newChat.click();
    await tab.waitForURL((url) => url.hash.startsWith(`#bot/${concurrentBot.id}/`) && !url.hash.endsWith(`/${opened.id}`));
    assert.equal((await userClient.listConversations(concurrentBot.id)).length, 3);
  } finally {
    bothListed.resolve();
    await Promise.all(chats.map((tab) => tab.close()));
  }
  assert.deepEqual(errors, [], worker.diagnostics());
});

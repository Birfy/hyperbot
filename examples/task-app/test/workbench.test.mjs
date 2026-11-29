import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { modelReply, startModelStream } from "../../../tests/support/openai.mjs";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { createChatApp } from "../../../apps/chat/dist/server.js";
import { createApi } from "../../../apps/server/dist/api.js";
import { ComputerManager } from "../../../apps/server/dist/computers.js";
import { Store } from "../../../apps/server/dist/store.js";
import { WorkerRuntime } from "../../../apps/server/dist/runtime.js";
import { KeywordMemories, RecentTurns } from "../../../packages/core/dist/index.js";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { start } from "../../../tests/support/process.mjs";
import { createTaskApp } from "../dist/server.js";

const ownerKey = "workbench-browser-owner-token";
const workerKey = "workbench-browser-worker-token";
const output = "test-results/task";
const checklistMarkdown = "# 交接清单\n已确认交付。\n<strong>说明</strong>\n";

function tool(id, name, args) {
  return { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] };
}

async function fixtureModel(t) {
  let requests = 0;
  let failAutomation = true;
  let handoffFailures = 2;
  let handoffTarget;
  let returnedDesktopFrame = false;
  const releaseReply = Promise.withResolvers();
  const releaseHandoffFailure = Promise.withResolvers();
  t.after(() => { releaseReply.resolve(); releaseHandoffFailure.resolve(); });
  const server = createServer(async (request, response) => {
    const bytes = [];
    for await (const chunk of request) bytes.push(chunk);
    const body = JSON.parse(Buffer.concat(bytes).toString("utf8"));
    const { messages } = body;
    if (messages.some(({ content }) => typeof content === "string" && content.includes("只输出一个 JSON 对象"))) {
      modelReply(response, body, { role: "assistant", content: '{"decision":"respond","effort":"quick","reason":"fixture"}' },
        { id: `judge-${++requests}`, model: "workbench-model" });
      return;
    }
    const user = messages.findLast(({ role }) => role === "user")?.content;
    const context = typeof user === "string" && user.startsWith("{") ? JSON.parse(user) : { current_request: user };
    const input = context.current_request;
    const previous = new Set(messages.flatMap(({ tool_calls = [] }) => tool_calls).map(({ id }) => id));
    let message = { role: "assistant", content: "独立任务已完成。" };
    if (input === "生成交接清单") {
      if (!previous.has("choose")) message = tool("choose", "ask_user", { question: "清单使用哪种格式？", options: ["Markdown", "纯文本"] });
      else if (!previous.has("write")) message = tool("write", "save_text_artifact", {
        name: "交接清单.md", text: checklistMarkdown, format: "markdown",
      });
      else if (body.stream) {
        const stream = startModelStream(response, { id: `chatcmpl-workbench-${++requests}`, model: "workbench-model" });
        stream.write({ content: "交接清单" });
        await releaseReply.promise;
        stream.write({ content: "已经交付。" });
        stream.finish();
        return;
      } else message = { role: "assistant", content: "交接清单已经交付。" };
    } else if (input === "从私聊读取交接清单" || input === "用交接清单启动独立任务") {
      const file = context.input_artifacts?.[0];
      const hasReader = body.tools?.some(({ function: definition }) => definition.name === "read_artifact");
      const result = messages.find(({ tool_call_id }) => tool_call_id === "read-notes");
      if (!result && file && hasReader) message = tool("read-notes", "read_artifact", { artifact_id: file.id });
      else if (String(result?.content).includes("已确认交付")) message = { role: "assistant", content: "已读取原始交接清单。" };
      else message = { role: "assistant", content: "读取附件失败。" };
    } else if (input === "在工作台接管电脑" || previous.has("workbench-takeover")) {
      const returned = messages.find(({ role, tool_call_id }) => role === "tool" && tool_call_id === "workbench-takeover");
      if (returned) returnedDesktopFrame = JSON.stringify(messages).includes("data:image/png;base64,");
      message = returned ? { role: "assistant", content: "电脑已归还，原任务已完成。" }
        : tool("workbench-takeover", "computer_request_takeover", { reason: "请在原窗口输入验收文字。" });
    } else if (input === "留在待办") {
      message = tool("park", "ask_user", { question: "需要人工确认是否继续。" });
    } else if (input === "补跑自动化任务") {
      if (failAutomation) {
        failAutomation = false;
        response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
          error: { type: "invalid_request_error", message: "fixture fails this attempt" },
        }));
        return;
      }
      message = { role: "assistant", content: "自动化已补跑。" };
    } else if (input === "接力生成简报") {
      const saved = messages.find(({ tool_call_id }) => tool_call_id === "stage-file");
      if (!saved) message = tool("stage-file", "save_text_artifact", {
        name: "阶段材料.md", text: "# 阶段材料\n", format: "markdown",
      });
      else message = tool("pass-stage", "delegate", {
        bot_id: handoffTarget,
        instruction: "用阶段材料完成简报", summary: "继续处理阶段材料。",
        artifact_ids: [String(saved.content).match(/Artifact ID: ([a-f0-9-]{36})/)?.[1]],
      });
    } else if (input === "用阶段材料完成简报") {
      if (handoffFailures > 0) {
        handoffFailures--;
        if (handoffFailures === 0) await releaseHandoffFailure.promise;
        response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
          error: { type: "invalid_request_error", message: "fixture fails the handoff attempt" },
        }));
        return;
      }
      message = { role: "assistant", content: "接手任务已完成。" };
    }
    modelReply(response, body, message, {
      id: `chatcmpl-workbench-${++requests}`, model: "workbench-model", usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { base: `http://127.0.0.1:${server.address().port}/v1`, releaseReply: releaseReply.resolve,
    releaseHandoffFailure: releaseHandoffFailure.resolve,
    setHandoffTarget(id) { handoffTarget = id; },
    sawReturnedDesktopFrame: () => returnedDesktopFrame };
}

async function submitTask(page, input, attach = false) {
  await page.getByRole("button", { name: "＋ 新建任务", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "新建任务" });
  await dialog.getByLabel("任务说明").fill(input);
  if (attach) await dialog.getByLabel("关联会话").selectOption({ label: "会话 1" });
  await dialog.getByRole("button", { name: "提交任务" }).click();
  await page.getByRole("heading", { name: input, level: 2 }).waitFor();
}

test("task workbench and chat continue the same authorized Agent Core run across independent app credentials", {
  timeout: 100_000,
}, async (t) => {
  await mkdir(output, { recursive: true });
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined, headless: true });
  const context = await browser.newContext({ viewport: { width: 1310, height: 900 }, acceptDownloads: true });
  await context.tracing.start({ screenshots: true, snapshots: true });
  t.after(async () => {
    try { await context.tracing.stop({ path: join(output, "trace.zip") }); }
    finally { await browser.close(); }
  });
  const fixtureDesktop = await context.newPage();
  await fixtureDesktop.setViewportSize({ width: 1024, height: 768 });
  await fixtureDesktop.setContent('<h1>Hyperbot desktop fixture</h1><input aria-label="Review note">');
  const screenshot = await fixtureDesktop.screenshot();
  await fixtureDesktop.close();
  const runningDesktops = new Set();
  const desktopInput = Promise.withResolvers();
  const desktopBackend = {
    width: 1024, height: 768,
    async running() { return [...runningDesktops]; },
    async start(id) { runningDesktops.add(id); },
    async stop(id) { runningDesktops.delete(id); },
    async snapshot(id) { assert(runningDesktops.has(id)); return screenshot; },
    async input(id, event) { assert(runningDesktops.has(id)); desktopInput.resolve({ id, event }); },
    async clearClipboard() {},
  };
  const model = await fixtureModel(t);
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "workers/agent/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerKey, HYPERBOT_WORKER_PORT: "0",
    HYPERBOT_MODEL: "workbench-model", HYPERBOT_MODEL_URL: model.base, HYPERBOT_MODEL_KEY: "local-fixture", HYPERBOT_MODEL_ACCEPTS_IMAGES: "1",
  }, "Hyperbot worker listening at ");
  const store = new Store(":memory:", undefined, {
    id: "workbench-publisher", version: "1",
    publish(publication, commit) {
      const failures = publication.kind === "message" && publication.text === "接手任务已完成。" ? 2 : 1;
      if (publication.delivery.attempts < failures) throw new Error("Local delivery unavailable");
      return commit();
    },
  });
  const server = createApi({
    token: ownerKey, store, runtime: new WorkerRuntime(new URL(worker.address), workerKey), computers: new ComputerManager(store, desktopBackend),
    compressor: new RecentTurns(), retriever: new KeywordMemories(), memories: store,
  });
  t.after(() => server.close());
  const baseUrl = await server.listen({ host: "127.0.0.1", port: 0 });
  const admin = new HyperbotClient(baseUrl, ownerKey);
  const owner = await admin.createUser("Taylor");
  const chatApp = await admin.createApplication("Chat browser", ["bots", "groups"]);
  const taskApp = await admin.createApplication("Task browser", ["bots", "groups", "computers"]);
  const chatCredential = await admin.issueAppCredential(chatApp.id, owner.id);
  const taskCredential = await admin.issueAppCredential(taskApp.id, owner.id);
  const sdk = new HyperbotClient(baseUrl, taskCredential);
  const bot = await sdk.createBot("Field Notes", "Collect and deliver the user's notes.");
  await sdk.setBotTool(bot.id, "ask_user", true);
  await sdk.setBotTool(bot.id, "save_text_artifact", true);
  const conversation = await sdk.createConversation(bot.id);
  const chatKey = "workbench-browser-chat-access";
  const taskKey = "workbench-browser-task-access";
  const chat = createChatApp({ baseUrl, accessKey: chatKey, credential: chatCredential });
  const workbench = createTaskApp({ baseUrl, accessKey: taskKey, credential: taskCredential });
  t.after(() => Promise.all([chat.close(), workbench.close()]));
  const chatUrl = await chat.listen({ host: "127.0.0.1", port: 0 });
  const taskUrl = await workbench.listen({ host: "127.0.0.1", port: 0 });
  const page = await context.newPage();
  const chatPage = await context.newPage();
  const errors = [];
  for (const tab of [page, chatPage]) {
    tab.setDefaultTimeout(12_000);
    tab.on("pageerror", (error) => errors.push(error.message));
  }
  assert.equal((await page.request.get(`${taskUrl}/api/runs`)).status(), 401);
  const anotherApp = new HyperbotClient(baseUrl, chatCredential);
  const seed = await anotherApp.createRun(bot.id, "工作台打开前的任务", randomUUID());
  await anotherApp.waitForRun(seed.id, undefined, AbortSignal.timeout(8_000));
  const snapshot = await sdk.runs({ includeEventCursor: true });
  assert(snapshot.eventCursor > 0);
  const releaseListFeed = Promise.withResolvers();
  await page.route("**/api/events?*", async (route) => {
    await releaseListFeed.promise;
    await route.continue();
  }, { times: 1 });
  const openingFeed = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/events");
  await page.goto(taskUrl);
  await page.getByLabel("访问密钥").fill(taskKey);
  await page.getByRole("button", { name: "进入工作台" }).click();
  await page.getByRole("heading", { name: "任务", exact: true }).waitFor();
  assert(!String(await page.content()).includes(taskCredential));
  let external;
  try {
    const feedUrl = new URL((await openingFeed).url());
    assert.equal(feedUrl.searchParams.get("cursor"), String(snapshot.eventCursor));
    external = await anotherApp.createRun(bot.id, "工作台订阅前的跨应用任务", randomUUID());
    await anotherApp.waitForRun(external.id, undefined, AbortSignal.timeout(8_000));
    assert.equal(await page.locator(`#task-list [data-id="${external.id}"]`).count(), 0);
  } finally {
    releaseListFeed.resolve();
  }
  await page.locator(`#task-list [data-id="${external.id}"] [data-state="succeeded"]`).waitFor();

  await submitTask(page, "生成交接清单", true);
  await page.getByText("清单使用哪种格式？").waitFor();
  const [attached] = await sdk.listRuns(conversation.id);
  assert.equal(attached.conversationId, conversation.id);
  assert(page.url().endsWith(`#run/${attached.id}`));

  await page.getByLabel("任务状态").selectOption("succeeded");
  await page.locator("#task-list").getByRole("button", { name: /工作台打开前的任务/ }).click();
  await page.waitForURL(`**/#run/${seed.id}`);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "待我处理", exact: true }).click();
  const inbox = page.getByRole("dialog", { name: "待我处理" });
  await inbox.getByText("清单使用哪种格式？").waitFor();
  assert.equal(await page.locator(`#task-list [data-id="${attached.id}"]`).count(), 0);

  await chatPage.goto(`${chatUrl}/#bot/${bot.id}/${conversation.id}`);
  await chatPage.getByLabel("访问密钥").fill(chatKey);
  await chatPage.getByRole("button", { name: "继续" }).click();
  await chatPage.getByRole("button", { name: "Markdown", exact: true }).click();
  await inbox.getByRole("heading", { name: "请求确认 · Field Notes" }).waitFor();
  assert.equal(await inbox.getByText("清单使用哪种格式？").count(), 0);
  await page.screenshot({ path: join(output, "mobile-inbox.png") });
  await inbox.getByRole("button", { name: "打开任务 · Field Notes · 请求确认" }).click();
  await page.waitForURL(`**/#run/${attached.id}`);
  await page.getByRole("region", { name: "请求确认" }).and(page.locator(":focus")).waitFor();
  await page.setViewportSize({ width: 1310, height: 900 });
  await page.getByLabel("任务状态").selectOption("");
  const listPath = "**/api/runs?*";
  const unavailableList = (route) => route.fulfill({ status: 503, json: { error: "hyperbot_unavailable" } });
  await page.route(listPath, unavailableList);
  await page.reload();
  await page.getByRole("button", { name: "允许这一次" }).waitFor();
  await page.getByText("暂时无法读取任务。", { exact: true }).waitFor();
  await page.unroute(listPath, unavailableList);
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await page.locator("#task-list").getByRole("button", { name: /生成交接清单/ }).waitFor();
  assert(page.url().endsWith(`#run/${attached.id}`));

  const snapshotPath = `**/api/runs/${attached.id}/summary`;
  const unavailableDetail = (route) => route.fulfill({ status: 502, json: { error: "hyperbot_unavailable" } });
  await page.route(snapshotPath, unavailableDetail);
  await page.reload();
  await page.getByRole("heading", { name: "无法打开任务" }).waitFor();
  await page.unroute(snapshotPath, unavailableDetail);
  const navigationLength = await page.evaluate(() => history.length);
  await page.getByRole("button", { name: "重试任务详情", exact: true }).click();
  await page.getByRole("button", { name: "允许这一次" }).waitFor();
  assert(page.url().endsWith(`#run/${attached.id}`));
  assert.equal(await page.evaluate(() => history.length), navigationLength);
  assert.equal(await page.locator("#detail-heading").evaluate((heading) => document.activeElement === heading), true);
  // A refresh from the outgoing document can also request the selected task during navigation.
  const disconnectDetail = (route) => route.abort();
  await page.route(snapshotPath, disconnectDetail);
  await page.reload();
  await page.getByRole("heading", { name: "无法打开任务" }).waitFor();
  await page.unroute(snapshotPath, disconnectDetail);
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await page.getByRole("button", { name: "允许这一次" }).waitFor();
  assert(page.url().endsWith(`#run/${attached.id}`));
  await page.screenshot({ path: join(output, "desktop-approval.png") });
  await page.getByRole("button", { name: "允许这一次" }).click();
  const failedSnapshot = Promise.withResolvers();
  try {
    await Promise.all([page, chatPage].map((tab) => tab.locator("[data-stream-output]").filter({ hasText: /^交接清单$/ }).waitFor()));
    await page.route(snapshotPath, async (route) => {
      await route.abort();
      failedSnapshot.resolve();
    });
  } finally {
    model.releaseReply();
  }
  await page.locator("#timeline").getByText("完成", { exact: true }).waitFor();
  await failedSnapshot.promise;
  assert.equal(await page.locator('#detail-heading [data-state="succeeded"]').count(), 0);
  await context.setOffline(true);
  await page.getByText("连接已断开", { exact: true }).waitFor();
  await page.unroute(snapshotPath);
  await page.route(`**/api/runs/${attached.id}/events?*`, (route) =>
    route.fulfill({ status: 503, contentType: "text/plain", body: "temporarily unavailable" }), { times: 1 });
  await context.setOffline(false);
  await page.getByText("交接清单已经交付。", { exact: true }).waitFor();
  await page.getByText("归档完成", { exact: true }).waitFor();
  await chatPage.getByText("交接清单已经交付。", { exact: true }).waitFor();
  assert.equal(await page.locator("#timeline").getByText("请求用户处理", { exact: true }).count(), 2);

  const download = page.waitForEvent("download");
  await page.getByRole("link", { name: /交接清单\.md/ }).click();
  const file = await download;
  assert.equal(file.suggestedFilename(), "交接清单.md");
  assert.equal(await readFile(await file.path(), "utf8"), checklistMarkdown);
  await page.getByRole("button", { name: "预览 交接清单.md", exact: true }).click();
  const preview = page.getByRole("dialog", { name: "交接清单.md", exact: true });
  await preview.getByRole("link", { name: "下载文件" }).waitFor();
  assert.equal(await preview.locator("pre").textContent(), checklistMarkdown);
  assert.equal(await preview.locator("pre strong").count(), 0);
  await preview.getByRole("button", { name: "关闭" }).click();
  const [notes] = await sdk.listArtifacts(attached.id);
  const quoteFile = chatPage.getByRole("button", { name: "引用 交接清单.md", exact: true });
  await quoteFile.click();
  await chatPage.getByRole("button", { name: "移除引用 交接清单.md", exact: true }).click();
  await quoteFile.click();
  await chatPage.getByRole("textbox", { name: "消息" }).fill("从私聊读取交接清单");
  await chatPage.getByRole("button", { name: /^发送/ }).click();
  await chatPage.getByText("已读取原始交接清单。", { exact: true }).waitFor();
  const privateReuse = (await sdk.listRuns(conversation.id)).find(({ input }) => input === "从私聊读取交接清单");
  assert.deepEqual((await sdk.listInputArtifacts(privateReuse.id)).map(({ id }) => id), [notes.id]);

  await page.getByRole("button", { name: "用 交接清单.md 新建任务" }).click();
  const newWithFile = page.getByRole("dialog", { name: "新建任务" });
  await newWithFile.getByText("输入文件 · 交接清单.md").waitFor();
  await newWithFile.getByLabel("任务说明").fill("用交接清单启动独立任务");
  await newWithFile.getByRole("button", { name: "提交任务" }).click();
  await page.getByText("已读取原始交接清单。", { exact: true }).waitFor();
  await page.getByRole("heading", { name: "输入文件" }).waitFor();
  const standaloneReuse = await sdk.getRun(page.url().split("#run/").at(-1));
  assert.equal(standaloneReuse.conversationId, null);
  assert.deepEqual((await sdk.listInputArtifacts(standaloneReuse.id)).map(({ id }) => id), [notes.id]);

  await submitTask(page, "留在待办");
  await page.getByText("需要人工确认是否继续。").waitFor();
  const parked = (await sdk.runs({ state: "waiting_user" })).items[0].run;
  assert.equal(parked.conversationId, null);
  await submitTask(page, "运行另一个任务");
  await page.getByText("独立任务已完成。", { exact: true }).waitFor();
  const retryInput = "发送回执丢失后重试";
  const conversationsBefore = (await sdk.listConversations(bot.id)).length;
  let createdConversation;
  const conversationPath = `**/api/bots/${bot.id}/conversations`;
  await page.route(conversationPath, async (route) => {
    if (route.request().method() !== "POST" || createdConversation) return route.continue();
    const accepted = await route.fetch();
    assert.equal(accepted.ok(), true);
    createdConversation = await accepted.json();
    await route.abort();
  });
  let acceptedRun;
  const runPath = "**/api/runs";
  await page.route(runPath, async (route) => {
    if (route.request().method() !== "POST" || acceptedRun) return route.continue();
    const accepted = await route.fetch();
    assert.equal(accepted.ok(), true);
    acceptedRun = await accepted.json();
    await route.abort();
  });
  async function sendWithoutOpeningResult() {
    await page.getByRole("button", { name: "＋ 新建任务", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "新建任务" });
    await dialog.getByLabel("任务说明").fill(retryInput);
    await dialog.getByLabel("关联会话").selectOption({ label: "新建会话" });
    await dialog.getByRole("button", { name: "提交任务" }).click();
  }
  await sendWithoutOpeningResult();
  await page.getByText("连接中断。恢复网络后可以重试。", { exact: true }).waitFor();
  assert(createdConversation?.id);
  assert.equal(acceptedRun, undefined);
  assert.equal((await sdk.listConversations(bot.id)).length, conversationsBefore + 1);
  await page.reload();
  await sendWithoutOpeningResult();
  await page.getByText("连接中断。恢复网络后可以重试。", { exact: true }).waitFor();
  assert.equal(acceptedRun?.conversationId, createdConversation.id);
  await page.reload();
  await sendWithoutOpeningResult();
  await page.getByRole("heading", { name: retryInput, exact: true }).waitFor();
  assert(page.url().endsWith(`#run/${acceptedRun.id}`));
  assert.equal((await sdk.listConversations(bot.id)).length, conversationsBefore + 1);
  await page.unroute(runPath);
  await page.unroute(conversationPath);
  await page.getByLabel("任务状态").selectOption("waiting_user");
  const queue = page.locator("#task-list");
  await queue.getByRole("button", { name: /留在待办/ }).click();
  await page.route(`**/api/runs/${parked.id}/cancel`, (route) => {
    assert.deepEqual(route.request().postDataJSON(), { expectedAttempt: 0 });
    return route.continue({ postData: { expectedAttempt: 1 } });
  }, { times: 1 });
  await page.getByRole("button", { name: "停止任务" }).click();
  await page.getByText("任务已进入新的执行轮次。请查看当前状态后再操作。", { exact: true }).waitFor();
  assert.equal((await sdk.getRun(parked.id)).state, "waiting_user");
  await page.getByRole("button", { name: "停止任务" }).click();
  await page.locator("#detail-heading").getByText("已取消", { exact: true }).waitFor();
  assert.equal((await sdk.getRun(parked.id)).state, "cancelled");
  assert.deepEqual((await sdk.listRuns(conversation.id)).map(({ id }) => id), [attached.id, privateReuse.id]);

  await page.getByLabel("任务状态").selectOption("");
  const { id: computerId } = await sdk.botComputer(bot.id);
  await sdk.setBotTool(bot.id, "computer_request_takeover", true);
  const desktopRun = await sdk.createRun(bot.id, "在工作台接管电脑", randomUUID());
  await page.getByRole("button", { name: "待我处理", exact: true }).click();
  await inbox.getByRole("heading", { name: "需要接管电脑 · Field Notes" }).waitFor();
  await inbox.getByRole("button", { name: /^打开任务/ }).click();
  await page.waitForURL(`**/#run/${desktopRun.id}`);
  const desktop = page.getByRole("dialog", { name: "Field Notes的电脑" });
  await page.route(`**/api/bots/${bot.id}/computer/lease`, (route) => {
    assert.deepEqual(route.request().postDataJSON(), { runId: desktopRun.id, expectedAttempt: 0 });
    return route.continue({ postData: { runId: desktopRun.id, expectedAttempt: 1 } });
  }, { times: 1 });
  await page.locator("#detail-heading").getByRole("button", { name: "电脑", exact: true }).click();
  await desktop.getByRole("button", { name: "接管电脑" }).click();
  await desktop.getByText("任务已进入新的执行轮次。请查看当前状态后再操作。", { exact: true }).waitFor();
  await desktop.getByRole("button", { name: "关闭", exact: true }).click();
  const takeover = page.getByRole("region", { name: "需要接管电脑" });
  await takeover.getByRole("button", { name: "打开电脑并接管" }).click();
  await desktop.getByRole("button", { name: "接管电脑" }).click();
  await desktop.getByRole("img", { name: "Bot 电脑实时画面" }).waitFor();
  const input = desktop.getByRole("textbox", { name: "输入到电脑" });
  await input.fill("工作台接管验收");
  await desktop.getByRole("button", { name: "输入", exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#desktop-paste input')?.value === "");
  assert.deepEqual(await desktopInput.promise, { id: computerId, event: { type: "text", text: "工作台接管验收" } });
  await page.route(`**/api/bots/${bot.id}/computer/lease`, async (route) => {
    assert.equal(route.request().method(), "DELETE");
    await route.fulfill({ status: 503, json: { error: "computer_backend_unavailable" } });
  }, { times: 1 });
  await desktop.getByRole("button", { name: "归还电脑" }).click();
  await desktop.getByText("桌面服务暂时不可用。", { exact: true }).waitFor();
  assert.equal((await sdk.getRun(desktopRun.id)).state, "waiting_user");
  await page.route(`**/api/bots/${bot.id}/computer/lease`, async (route) => {
    assert.equal(route.request().method(), "DELETE");
    const response = await route.fetch();
    assert.equal(response.status(), 204);
    await route.abort();
  }, { times: 1 });
  await desktop.getByRole("button", { name: "归还电脑" }).click();
  await desktop.getByText("连接中断。恢复网络后可以重试。", { exact: true }).waitFor();
  await sdk.waitForRun(desktopRun.id, undefined, AbortSignal.timeout(8_000));
  await desktop.getByText("归还状态待确认，可以重试。", { exact: true }).waitFor();
  await desktop.getByRole("button", { name: "归还电脑" }).click();
  await desktop.waitFor({ state: "hidden" });
  await page.getByText("电脑已归还，原任务已完成。", { exact: true }).waitFor();
  assert(page.url().endsWith(`#run/${desktopRun.id}`));
  assert.equal((await sdk.getRun(desktopRun.id)).state, "succeeded");
  assert.equal((await sdk.botComputer(bot.id)).id, computerId);
  assert.deepEqual(await sdk.listActions(desktopRun.id), []);
  assert(model.sawReturnedDesktopFrame());
  await page.getByRole("button", { name: "电脑", exact: true }).click();
  await desktop.getByRole("button", { name: "接管电脑" }).click();
  await desktop.getByRole("button", { name: "归还电脑" }).click();
  await desktop.getByRole("button", { name: "接管电脑" }).waitFor();
  await desktop.getByRole("button", { name: "关闭" }).click();
  const group = await sdk.createGroup("交付群");
  await sdk.addGroupMember(group.id, "bot", bot.id);
  const { runs: [groupRun] } = await sdk.postGroupMessage(group.id,
    { input: "发送群通知", mentionedBotIds: [bot.id] }, randomUUID());
  await sdk.waitForRun(groupRun.id, undefined, AbortSignal.timeout(8_000));
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await queue.getByRole("button", { name: /发送群通知/ }).click();
  await page.getByRole("heading", { name: "待投递" }).waitFor();
  assert.equal((await sdk.listGroupMessages(group.id)).length, 1);
  await page.getByRole("button", { name: "重试投递 群聊回复" }).click();
  await page.getByRole("heading", { name: "待投递" }).waitFor({ state: "hidden" });
  const messages = await sdk.listGroupMessages(group.id);
  assert.deepEqual(messages.filter(({ authorKind }) => authorKind === "bot").map(({ runId }) => runId), [groupRun.id]);

  const schedule = await sdk.createSchedule({
    botId: bot.id, name: "自动化恢复", instruction: "补跑自动化任务", startAtLocal: "2099-12-29T08:00",
    timeZone: "UTC", cadence: "once",
  });
  const occurrence = await sdk.runScheduleNow(schedule.id, randomUUID());
  assert.equal((await sdk.waitForRun(occurrence.runId, undefined, AbortSignal.timeout(8_000))).state, "failed");
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await queue.getByRole("button", { name: /补跑自动化任务/ }).click();
  await page.getByText("归档完成", { exact: true }).waitFor();
  await page.route(`**/api/runs/${occurrence.runId}/retry-automation`, async (route) => {
    const accepted = await route.fetch();
    assert(accepted.ok());
    assert.equal((await accepted.json()).attempt, 1);
    await route.abort();
  }, { times: 1 });
  await page.getByRole("button", { name: "重试自动化" }).click();
  await page.getByText("连接中断。恢复网络后可以重试。", { exact: true }).waitFor();
  assert.equal((await sdk.waitForRun(occurrence.runId, undefined, AbortSignal.timeout(8_000))).state, "succeeded");
  await page.getByText("自动化已补跑。", { exact: true }).waitFor();
  await page.locator("#timeline").getByText(/执行器返回失败/).waitFor();
  assert.equal((await sdk.getRun(occurrence.runId)).attempt, 1);

  const editor = await sdk.createBot("Editor", "Finish briefs from stage files.");
  model.setHandoffTarget(editor.id);
  await sdk.addGroupMember(group.id, "bot", editor.id);
  const { runs: [handoff] } = await sdk.postGroupMessage(group.id, {
    input: "接力生成简报", mentionedBotIds: [bot.id], handoffBotId: editor.id,
  }, randomUUID());
  await page.goto(`${taskUrl}/#run/${handoff.id}`);
  await page.getByRole("button", { name: "允许这一次" }).click();
  const failedHandoff = await sdk.waitForRun(handoff.id, undefined, AbortSignal.timeout(12_000));
  assert.equal(failedHandoff.state, "failed", worker.diagnostics());
  assert(failedHandoff.childRunId);
  const childId = failedHandoff.childRunId;
  const [stage] = await sdk.listArtifacts(handoff.id);
  assert.equal(stage.name, "阶段材料.md");
  assert.equal((await sdk.runSummary(childId)).canRetryHandoff, true);

  await page.getByRole("link", { name: /阶段材料\.md/ }).waitFor();
  await page.getByRole("button", { name: "查看接手任务" }).click();
  assert(page.url().endsWith(`#run/${childId}`));
  await page.getByRole("heading", { name: "输入文件" }).waitFor();
  await page.getByRole("button", { name: "预览 阶段材料.md" }).click();
  const stagePreview = page.getByRole("dialog", { name: "阶段材料.md" });
  await stagePreview.getByRole("link", { name: "下载文件" }).waitFor();
  assert.equal(await stagePreview.locator("pre").textContent(), "# 阶段材料\n");
  await stagePreview.getByRole("button", { name: "关闭" }).click();

  await chatPage.goto(`${chatUrl}/?view=group#group/${group.id}`);
  const childCard = chatPage.locator(`[data-run-id="${childId}"]`);
  await childCard.getByRole("button", { name: "重试接手" }).waitFor();
  await sdk.removeGroupMember(group.id, "bot", editor.id);
  assert.equal((await sdk.runSummary(childId)).canRetryHandoff, false);
  await chatPage.reload();
  await childCard.getByText("执行失败", { exact: true }).waitFor();
  await page.reload();
  await page.locator("#detail-heading").getByText("执行失败", { exact: true }).waitFor();
  assert.equal(await childCard.getByRole("button", { name: "重试接手" }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "重试接手" }).count(), 0);
  assert.equal(await page.getByRole("heading", { name: "输入文件" }).count(), 0);
  await page.getByRole("button", { name: "查看上游任务" }).click();
  await page.getByRole("link", { name: /阶段材料\.md/ }).waitFor();

  await sdk.addGroupMember(group.id, "bot", editor.id);
  await page.getByRole("button", { name: "查看接手任务" }).click();
  await page.getByText("归档完成", { exact: true }).waitFor();
  const staleSnapshot = Promise.withResolvers();
  const releaseSnapshot = Promise.withResolvers();
  await chatPage.route(`**/api/runs/${childId}/summary`, async (route) => {
    const response = await route.fetch();
    const summary = await response.json();
    staleSnapshot.resolve(summary);
    await releaseSnapshot.promise;
    await route.fulfill({ response, json: summary });
  }, { times: 1 });
  try {
    await chatPage.reload();
    assert.equal((await staleSnapshot.promise).run.attempt, 0);
    await sdk.retryHandoff(childId, randomUUID(), 0);
    await childCard.getByText("运行中", { exact: true }).waitFor();
    model.releaseHandoffFailure();
    await childCard.getByText("执行失败", { exact: true }).waitFor();
  } finally {
    model.releaseHandoffFailure();
    releaseSnapshot.resolve();
  }
  const retryLatest = childCard.getByRole("button", { name: "重试接手" }).and(chatPage.locator("[data-attempt='1']"));
  await retryLatest.click();
  await page.getByText("接手任务已完成。", { exact: true }).waitFor();
  assert(page.url().endsWith(`#run/${childId}`));
  assert.equal((await sdk.getRun(childId)).attempt, 2);
  assert.deepEqual((await sdk.listInputArtifacts(childId)).map(({ id }) => id), [stage.id]);
  await page.getByRole("button", { name: "重试投递 群聊回复" }).waitFor();
  await page.getByRole("button", { name: "查看上游任务" }).click();
  await page.waitForURL(`**/#run/${handoff.id}`);
  await page.getByRole("link", { name: /阶段材料\.md/ }).waitFor();
  await page.locator("#event-status").getByText("等待投递", { exact: true }).waitFor();
  const handoffDelivery = page.getByRole("button", { name: "重试投递 接手 Bot 的群聊回复", exact: true });
  await handoffDelivery.waitFor();
  const pendingEvents = page.locator("#timeline").getByText("群聊投递待重试", { exact: true });
  await pendingEvents.first().waitFor();
  assert.equal(await pendingEvents.count(), 1);
  await childCard.getByRole("button", { name: "重试投递", exact: true }).click();
  await pendingEvents.nth(1).waitFor();
  await handoffDelivery.click();
  await page.getByRole("heading", { name: "待投递" }).waitFor({ state: "hidden" });
  await page.locator("#timeline").getByText("群聊投递完成", { exact: true }).waitFor();
  await page.getByText("归档完成", { exact: true }).waitFor();
  await chatPage.getByText("接手任务已完成。", { exact: true }).waitFor();
  assert.deepEqual((await sdk.listResultDeliveries(childId)).map(({ attempts, status }) => [attempts, status]), [[3, "published"]]);
  assert.equal((await sdk.getRun(childId)).attempt, 2);
  await page.reload();
  await page.locator("#timeline").getByText("群聊投递完成", { exact: true }).waitFor();
  assert.equal(await handoffDelivery.count(), 0);
  assert.deepEqual((await sdk.listGroupMessages(group.id)).filter(({ runId }) => runId === childId)
    .map(({ authorId }) => authorId), [editor.id]);

  await queue.getByRole("button", { name: /生成交接清单/ }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await page.screenshot({ path: join(output, "mobile-result.png"), fullPage: true });
  assert.deepEqual(errors, [], worker.diagnostics());
});

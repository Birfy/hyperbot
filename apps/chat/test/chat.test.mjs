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
import { createApi } from "../../../packages/http/dist/api.js";
import { createDesktopTestApi } from "../../../tests/support/computer-lifecycle.mjs";
import { ComposioProvider, readConnectorPolicy } from "../../../packages/composio/dist/gateway.js";
import { ComposioSdkTransport } from "../../../packages/composio/dist/index.js";
import { ComputerManager } from "../../../packages/execution/dist/computers.js";
import { WorkerRuntime } from "../../../packages/agent-core/dist/index.js";
import { Store } from "../../../packages/persistence/dist/store.js";
import { FeatureSwitches } from "../../../packages/persistence/dist/features.js";
import { KeywordMemories, RecentTurns } from "../../../packages/core/dist/index.js";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { start } from "../../../tests/support/process.mjs";
import { conversationScheduleProfile } from "../../../tests/support/conversation-schedule.mjs";
import { writePerformanceReport } from "../../../tests/support/performance.mjs";
import { createChatApp } from "../dist/server.js";

const adminToken = "hyperbot-browser-owner-fixture";
const workerToken = "hyperbot-browser-worker-fixture";
const accessKey = "hyperbot-browser-access-fixture";
const output = "test-results/chat";

function tool(id, name, args) {
  return { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] };
}

function fixtureModel(t, beforeReply, beforeBriefingTool) {
  const requests = [];
  const modes = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const { messages } = body;
    requests.push(messages);
    if (messages.some(({ role, content }) => role === "system" && typeof content === "string" && content.includes("Respond with TEXT ONLY"))) {
      modes.push({ type: "compaction" });
      modelReply(response, body, { role: "assistant", content: "<summary>Earlier project discussion.</summary>" },
        { id: "context-compaction", model: body.model });
      return;
    }
    if (messages.some(({ content }) => typeof content === "string" && content.includes('"decision":"ignore|respond|intervene"'))) {
      modelReply(response, body, { role: "assistant", content: JSON.stringify({ decision: "respond", effort: "quick", reason: "fixture" }) },
        { id: "group-participation", model: "chat-fixture" });
      return;
    }
    const current = messages.findLast(({ role, content }) => role === "user" && typeof content === "string" && !content.startsWith("[STEERING] "))?.content;
    let prompt = current;
    if (current?.startsWith("{")) {
      try { prompt = JSON.parse(current).current_request ?? current; } catch { /* plain text */ }
    }
    const system = messages.find(({ role }) => role === "system")?.content ?? "";
    if (system.startsWith("Write a brief opening line")) {
      assert.equal(body.thinking?.type, "disabled");
      assert(!body.tools?.length);
      const task = JSON.parse(current).request;
      modes.push({ prompt: task, type: "opening" });
      modelReply(response, body, { role: "assistant", content: task.startsWith("Review this poem:")
        ? "我先看意象和节奏，再给出一条修改建议。" : "" }, { id: "task-opening", model: body.model });
      return;
    }
    modes.push({ prompt, type: body.thinking?.type });
    await beforeReply?.(prompt);
    const used = new Set(messages.flatMap(({ tool_calls = [] }) => tool_calls).map(({ id }) => id));
    let text = "Ready to continue.";
    let result;
    if (prompt === "Check the briefing format") {
      if (!used.has("format")) {
        result = tool("format", "ask_user", { question: "What file format should I use?", options: ["Markdown", "Plain text"] });
        if (beforeBriefingTool && body.stream) {
          const stream = startModelStream(response, { id: "briefing-progress", model: body.model });
          stream.write({ content: "I’m checking the briefing requirements." });
          await beforeBriefingTool();
          stream.write({ tool_calls: result.tool_calls.map((call, index) => ({ ...call, index })) });
          stream.finish("tool_calls");
          return;
        }
      }
      else text = "The briefing format is confirmed.";
    } else if (prompt === "Generate a briefing") {
      if (!used.has("format")) result = tool("format", "ask_user", { question: "What file format should I use?", options: ["Markdown", "Plain text"] });
      else if (!used.has("save")) result = tool("save", "save_text_artifact", { name: "Team briefing.md", text: "# Team briefing\nDone.\n", format: "markdown" });
      else text = "The briefing was delivered.";
    } else if (prompt === "Schedule a review") {
      if (!used.has("schedule")) result = tool("schedule", "schedule_follow_up", { name: "Review draft", instruction: "Ask for the current draft.",
        startAtLocal: new Date(Date.now() + 3_600_000).toISOString().slice(0, 16), timeZone: "UTC", cadence: "once" });
      else text = "Review scheduled.";
    } else if (prompt === "请让 Quill 说句话" || prompt === "先写一句诗，然后请 Quill 点评") {
      const delegate = body.tools.find(({ function: tool }) => tool.name === "delegate").function;
      const recipient = delegate.parameters.properties.bot_id;
      const roster = JSON.parse(recipient.description.slice(recipient.description.indexOf("[{")));
      const quill = roster.find(({ name }) => name === "Quill");
      assert.deepEqual(recipient.enum, [quill.id]);
      const poem = prompt.startsWith("先写");
      result = tool("speak", "delegate", { bot_id: quill.id,
        instruction: poem ? "Review this poem: Moonlight crosses the quiet river." : "Say hello to the group.",
        summary: "Internal handoff context.", artifact_ids: [],
        ...(poem && { public_reply: "Moonlight crosses the quiet river." }) });
    } else if (prompt === "Say hello to the group.") {
      assert(!body.tools?.some(({ function: tool }) => tool.name === "delegate"));
      text = "Hi, this is Quill.";
    } else if (prompt === "Review this poem: Moonlight crosses the quiet river.") {
      text = "The poem sets a quiet scene.";
    } else if (prompt === "Both bots please respond.") {
      assert(!body.tools?.some(({ function: tool }) => tool.name === "delegate"));
      text = "I have read the group message.";
    } else if (prompt === "Start a group handoff") {
      text = system.includes("Quill") ? "Quill I took over and finished publishing." : "Atlas The first stage is complete.";
    } else if (prompt === "Write a morning briefing") {
      text = system.includes("Quill") ? "The weekday briefing was delivered." : "Atlas The briefing materials are organized.";
    } else if (prompt === "Open the computer") {
      if (!used.has("takeover")) result = tool("takeover", "computer_request_takeover", { reason: "Sign in to the test site in the same window." });
      else text = "Computer returned. The task continued to completion.";
    }
    const message = result ?? { role: "assistant", content: text };
    modelReply(response, body, message, {
      id: `chatcmpl-${requests.length}`, model: "chat-fixture", usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
    });
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () =>
    resolve({ base: `http://127.0.0.1:${server.address().port}/v1`, requests, modes })));
}

async function addBot(page, name, instruction) {
  await page.getByRole("button", { name: "New Bot", exact: true }).first().click();
  const sheet = page.getByRole("dialog", { name: "New Bot" });
  await sheet.getByLabel("Name").fill(name);
  await sheet.getByLabel("Bot instructions").fill(instruction);
  await sheet.getByRole("button", { name: "Create and chat" }).click();
  await sheet.waitFor({ state: "hidden" });
  await page.getByRole("heading", { name, exact: true, level: 1 }).waitFor();
}

async function message(page, text) {
  await page.getByRole("textbox", { name: "Message" }).fill(text);
  await page.getByRole("button", { name: "Send", exact: false }).click();
}

test("the chat composer uploads files and shows images in the sent message", { timeout: 25_000 }, async (t) => {
  const store = new Store(":memory:");
  const base = createApi({ store, token: adminToken, memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns(),
    runtime: { async execute({ runId }) { return { protocol: 1, runId, output: "Received the files." }; } } });
  t.after(() => base.close());
  const address = await base.listen({ port: 0, host: "127.0.0.1" });
  const admin = new HyperbotClient(address, adminToken);
  const chat = createChatApp({ baseUrl: address, credential: adminToken, accessKey });
  t.after(() => chat.close());
  const website = await chat.listen({ port: 0, host: "127.0.0.1" });
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(website);
  const icon = page.locator('link[rel="icon"]');
  const iconPath = await icon.getAttribute("href");
  assert.ok(iconPath);
  const iconResponse = await page.request.get(new URL(iconPath, website).href);
  assert.equal(iconResponse.status(), 200);
  assert.match(iconResponse.headers()["content-type"], /^image\/png\b/);
  await page.locator(".sign-in .brand-mark").evaluate((image) => image.decode());
  await page.getByLabel("Access key").fill("incorrect-fixture-key");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("status").filter({ hasText: "The app access key is incorrect." }).waitFor();
  const initialInbox = page.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/actions" && response.ok());
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.locator(".navigation .brand-mark").evaluate((image) => image.decode());
  await initialInbox;
  const inboxButton = page.getByRole("button", { name: "Needs attention" });
  await page.route("**/api/actions", (route) =>
    route.fulfill({ status: 503, json: { error: "server_shutting_down" } }), { times: 1 });
  await inboxButton.click();
  await page.getByText("Hyperbot is restarting or shutting down.", { exact: false }).waitFor();
  const inbox = page.getByRole("dialog", { name: "Needs attention" });
  assert.equal(await inbox.count(), 0);
  await inboxButton.click();
  await inbox.getByText("Nothing needs your attention.").waitFor();
  await inbox.getByRole("button", { name: "Close" }).click();
  await addBot(page, "Reader", "Review attached files.");
  const choose = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Attach files" }).click();
  await (await choose).setFiles([
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("Review this note.") },
    { name: "sample.png", mimeType: "image/png", buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKz0AAAAASUVORK5CYII=", "base64") },
  ]);
  await page.getByRole("button", { name: "Remove reference sample.png" }).waitFor();
  await page.getByRole("button", { name: "Send", exact: false }).click();
  await page.getByText("Received the files.", { exact: true }).waitFor();
  const thumbnail = page.getByRole("img", { name: "sample.png" });
  await thumbnail.waitFor();
  await thumbnail.evaluate((img) => img.decode());
  const previewPath = "**/api/artifacts/*/preview";
  const marker = "private upstream fixture text";
  await page.route(previewPath, (route) =>
    route.fulfill({ status: 429, json: { error: marker } }), { times: 1 });
  await page.route(previewPath, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: marker }), { times: 1 });
  await page.getByRole("button", { name: "Preview notes.txt" }).click();
  const preview = page.getByRole("dialog", { name: "File preview" });
  await preview.getByText("Hyperbot returned an unreadable response.", { exact: false }).waitFor();
  assert.equal(await preview.getByText(marker).count(), 0);
  await preview.getByRole("button", { name: "Retry preview" }).click();
  await preview.getByText("Too many requests. Wait a moment and try again.", { exact: true }).waitFor();
  assert.equal(await preview.getByText(marker).count(), 0);
  await preview.getByRole("button", { name: "Retry preview" }).click();
  await page.getByText("Review this note.", { exact: true }).waitFor();
  const [bot] = await admin.listBots();
  const [conversation] = await admin.listConversations(bot.id);
  const [userMessage] = await admin.conversationMessages(conversation.id);
  assert.deepEqual(new Set(userMessage.artifacts.map(({ name }) => name)), new Set(["sample.png", "notes.txt"]));
});

test("an application group answers without a mention and hands off to a teammate named in chat", { timeout: 35_000 }, async (t) => {
  const allowReview = Promise.withResolvers();
  t.after(() => allowReview.resolve());
  const review = "Review this poem: Moonlight crosses the quiet river.";
  const model = await fixtureModel(t, (prompt) => prompt === review ? allowReview.promise : undefined);
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: "deepseek-v4-flash",
    HYPERBOT_MODEL_URL: model.base, HYPERBOT_MODEL_KEY: "local-fixture",
  }, "Hyperbot worker listening at ");
  const server = await start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_API_TOKEN: adminToken, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: worker.address,
    HYPERBOT_PORT: "0", HYPERBOT_DB: ":memory:", HYPERBOT_PROFILE: "application",
  }, "Hyperbot API listening at ");
  const client = new HyperbotClient(server.address, adminToken);
  const { id: groupId } = await client.createGroup("Routing room");
  const first = await client.createBot("Atlas", "Answer the group.");
  const second = await client.createBot("Quill", "Answer the group.");
  for (const bot of [first, second]) await client.addGroupMember(groupId, "bot", bot.id);
  const chat = createChatApp({ baseUrl: server.address, credential: adminToken, accessKey });
  t.after(() => chat.close());
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(await chat.listen({ host: "127.0.0.1", port: 0 }));
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Routing room", exact: true }).click();
  await message(page, "Who can help?");
  const publishedText = page.locator("[data-message-id] > .message-text");
  await publishedText.filter({ hasText: /^Ready to continue\.$/ }).waitFor();
  assert.deepEqual(model.modes.filter(({ prompt }) => prompt === "Who can help?"), [{ prompt: "Who can help?", type: "disabled" }]);
  const initial = await client.groupChat(groupId);
  assert.deepEqual(initial.messages[0].mentionedBotIds, []);
  assert.deepEqual(initial.runs.map(({ run }) => run.botId), [first.id]);
  const atlasReply = initial.messages.find(({ authorId }) => authorId === first.id);
  const { runs: [explicit] } = await client.postGroupMessage(groupId,
    { input: "Switch to Quill", mentionedBotIds: [second.id] }, randomUUID());
  await client.waitForRun(explicit.id, undefined, AbortSignal.timeout(10_000));
  const followup = { input: "Please continue." };
  const key = randomUUID();
  const automatic = await client.postGroupMessage(groupId, followup, key);
  assert.deepEqual(automatic.runs.map(({ botId }) => botId), [second.id]);
  const quoted = await client.postGroupMessage(groupId,
    { input: "Can you explain?", replyToMessageId: atlasReply.id }, randomUUID());
  assert.deepEqual(quoted.runs.map(({ botId }) => botId), [first.id]);
  await client.removeGroupMember(groupId, "bot", second.id);
  assert.deepEqual((await client.postGroupMessage(groupId, followup, key)).runs.map(({ id }) => id),
    automatic.runs.map(({ id }) => id));
  const afterRemoval = await client.postGroupMessage(groupId, { input: "Anyone still there?" }, randomUUID());
  assert.deepEqual(afterRemoval.runs.map(({ botId }) => botId), [first.id]);
  await client.waitForRun(afterRemoval.runs[0].id, undefined, AbortSignal.timeout(10_000));

  await client.createBot("Outside", "I am not a member of this group.");
  await client.addGroupMember(groupId, "bot", second.id);
  await page.getByRole("textbox", { name: "Message" }).press("@");
  await page.getByRole("checkbox", { name: "Atlas", exact: true }).check();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await message(page, "请让 Quill 说句话");
  await publishedText.filter({ hasText: /^Hi, this is Quill\.$/ }).waitFor();
  const handedOff = await client.groupChat(groupId);
  const request = handedOff.messages.find(({ text }) => text === "请让 Quill 说句话");
  const related = handedOff.runs.filter(({ sourceMessageId }) => sourceMessageId === request.id).map(({ run }) => run);
  const parent = related.find(({ botId }) => botId === first.id);
  const child = related.find(({ botId }) => botId === second.id);
  assert.equal(related.length, 2);
  assert.equal(child.parentRunId, parent.id);
  assert.equal(handedOff.messages.find(({ text }) => text === "Hi, this is Quill.").authorId, second.id);

  const call = await client.postGroupMessage(groupId,
    { input: "Both bots please respond.", mentionedBotIds: [first.id, second.id] }, randomUUID());
  await Promise.all(call.runs.map(({ id }) => client.waitForRun(id, undefined, AbortSignal.timeout(10_000))));
  const poem = await client.postGroupMessage(groupId, { input: "先写一句诗，然后请 Quill 点评", mentionedBotIds: [first.id] }, randomUUID());
  const opening = "我先看意象和节奏，再给出一条修改建议。";
  try {
    await page.locator("[data-stream-output]").filter({ hasText: opening }).waitFor();
  } finally { allowReview.resolve(); }
  await client.waitForRun(poem.runs[0].id, undefined, AbortSignal.timeout(10_000));
  await publishedText.filter({ hasText: /^The poem sets a quiet scene\.$/ }).waitFor();
  await page.getByText(opening, { exact: true }).waitFor({ state: "hidden" });
  assert.deepEqual(model.modes.filter(({ prompt }) => prompt === review).map(({ type }) => type), ["opening", "enabled"]);
  const finished = await client.groupChat(groupId);
  const replies = finished.messages.filter(({ replyTo }) => replyTo?.messageId === poem.message.id);
  assert.deepEqual(replies.map(({ authorId, text }) => [authorId, text]), [
    [first.id, "Moonlight crosses the quiet river."],
    [second.id, "The poem sets a quiet scene."],
  ]);
  assert(!finished.messages.some(({ text }) => text === "Internal handoff context."));
});

test("a standalone greeting in a long private chat can answer without waiting for compaction", { timeout: 30_000 }, async (t) => {
  const model = await fixtureModel(t);
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: "deepseek-v4-flash",
    HYPERBOT_MODEL_URL: model.base, HYPERBOT_MODEL_KEY: "local-fixture",
  }, "Hyperbot worker listening at ");
  const server = await start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_API_TOKEN: adminToken, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: worker.address,
    HYPERBOT_PORT: "0", HYPERBOT_DB: ":memory:", HYPERBOT_PROFILE: "application",
  }, "Hyperbot API listening at ");
  const client = new HyperbotClient(server.address, adminToken);
  const bot = await client.createBot("Atlas", "Answer the current message.");
  const conversation = await client.createConversation(bot.id);
  async function send(text) {
    const run = await client.sendMessage(conversation.id, text, randomUUID());
    assert.equal((await client.waitForRun(run.id, undefined, AbortSignal.timeout(8_000))).state, "succeeded");
    return client.runContext(run.id);
  }
  for (let index = 0; index < 9; index++) await send(`Project note ${index}`);
  const before = model.modes.length;
  const greeting = await send("你好！");
  assert.deepEqual(model.modes.slice(before), [{ prompt: "你好！", type: "disabled" }]);
  assert.equal(greeting.strategy.id, "recent-turns");
  assert.deepEqual(greeting.modelHistory.history.map(({ input }) => input), ["Project note 7", "Project note 8"]);
  const followup = await send("你好，接着上文帮我整理成一份交接笔记。");
  assert.equal(followup.strategy.id, "agent-core-full-compact");
  assert(model.modes.slice(before + 1).some(({ type }) => type === "compaction"));

  const attachment = await client.uploadArtifact("handover.txt", new TextEncoder().encode("Handover record RC-27.").buffer, randomUUID());
  const beforeAttachment = model.modes.length;
  const dispatch = await client.postMessage(conversation.id, { input: "你好！", artifactIds: [attachment.id] }, randomUUID());
  const [attachedRun] = dispatch.runs;
  assert.equal((await client.waitForRun(attachedRun.id, undefined, AbortSignal.timeout(8_000))).state, "succeeded");
  const attachedContext = await client.runContext(attachedRun.id);
  assert.equal(attachedContext.strategy.id, "agent-core-full-compact");
  assert(model.modes.slice(beforeAttachment).some(({ prompt, type }) => prompt === "你好！" && type === "enabled"));
  const request = model.requests.at(-1).findLast(({ role }) => role === "user");
  assert.deepEqual(JSON.parse(request.content).input_artifacts.map(({ id }) => id), [attachment.id]);
});

test("Chat sends plain follow-ups to the current Agent Core run in private and group conversations", { timeout: 38_000 }, async (t) => {
  let releaseProgress;
  const model = await fixtureModel(t, undefined, () => releaseProgress.promise);
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: "chat-fixture",
    HYPERBOT_MODEL_URL: model.base, HYPERBOT_MODEL_KEY: "local-fixture",
  }, "Hyperbot worker listening at ");
  const server = await start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_API_TOKEN: adminToken, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: worker.address,
    HYPERBOT_PORT: "0", HYPERBOT_DB: ":memory:", HYPERBOT_PROFILE: "application",
  }, "Hyperbot API listening at ");
  const client = new HyperbotClient(server.address, adminToken);
  const bot = await client.createBot("Planner", "Help the user prepare a briefing.", { enabledTools: ["ask_user", "save_text_artifact"] });
  const privateChat = await client.createConversation(bot.id);
  const group = await client.createGroup("Planning room");
  await client.addGroupMember(group.id, "bot", bot.id);
  const chat = createChatApp({ baseUrl: server.address, credential: adminToken, accessKey });
  t.after(() => chat.close());
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const website = await chat.listen({ host: "127.0.0.1", port: 0 });
  await page.goto(website);
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  for (const [name, id, room] of [["Planner", privateChat.id, false], ["Planning room", group.id, true]]) {
    await page.getByRole("button", { name, exact: true }).click();
    releaseProgress = Promise.withResolvers();
    const progress = page.getByText("I’m checking the briefing requirements.", { exact: true });
    try {
      await message(page, "Check the briefing format");
      await progress.waitFor();
    } finally { releaseProgress.resolve(); }
    await page.getByText("What file format should I use?", { exact: true }).waitFor();
    assert(await progress.isVisible());
    await page.reload();
    await page.getByText("What file format should I use?", { exact: true }).waitFor();
    assert(await progress.isVisible());
    const instruction = `Use a concise style for ${name}.`;
    const suffix = room ? `/api/groups/${id}/messages` : `/api/conversations/${id}/dispatch`;
    const sent = page.waitForResponse((response) => response.url() === website + suffix && response.request().method() === "POST");
    await message(page, instruction);
    const response = await sent;
    assert(response.ok());
    const submission = await response.json();
    const { steering, runs } = submission;
    assert.deepEqual(runs, []);
    assert.equal(steering.status, "pending");
    await page.getByText(instruction, { exact: true }).waitFor();
    const retry = await page.request.post(website + suffix, {
      headers: { origin: website }, data: response.request().postDataJSON(),
    });
    assert.equal(retry.status(), 200);
    assert.deepEqual(await retry.json(), submission);
    await page.getByRole("button", { name: "Markdown", exact: true }).click();
    await client.waitForRun(steering.runId, undefined, AbortSignal.timeout(10_000));
    await page.getByText("The briefing format is confirmed.", { exact: true }).waitFor();
    await progress.waitFor({ state: "hidden" });
    const events = await Array.fromAsync(client.events(steering.runId, 0, AbortSignal.timeout(10_000)));
    assert.deepEqual(events.filter(({ type }) => type === "run.output_changed").map(({ change }) => change), [
      { revision: 1, delta: "I’m checking the briefing requirements." },
      { revision: 2, delta: "The briefing format is confirmed.", replace: true },
      { revision: 3, delta: null },
    ]);
    assert.equal((await client.runSteering(steering.runId))[0].status, "received");
    assert(model.requests.some((history) => history.some(({ role, content }) => role === "user"
      && typeof content === "string" && content.includes("Run update") && content.includes(instruction))));
    // Replaying after the original run finishes must not create another run.
    const completedReplay = await page.request.post(website + suffix, {
      headers: { origin: website }, data: response.request().postDataJSON(),
    });
    assert.deepEqual((await completedReplay.json()).runs, []);
  }
});

test("Chat previews and approves a follow-up proposed in a conversation", { timeout: 32_000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-chat-follow-up-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const database = join(folder, "state.sqlite");
  const store = new Store(database);
  const planner = store.createBot("Planner", "Help arrange a follow-up.");
  store.close();
  const profile = await conversationScheduleProfile(folder, [planner.id]);
  const model = await fixtureModel(t);
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: "chat-fixture",
    HYPERBOT_MODEL_URL: model.base, HYPERBOT_MODEL_KEY: "local-fixture",
  }, "Hyperbot worker listening at ");
  const server = await start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_API_TOKEN: adminToken, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: worker.address,
    HYPERBOT_PORT: "0", HYPERBOT_DB: database, HYPERBOT_PROFILE: profile,
  }, "Hyperbot API listening at ");
  const chat = createChatApp({ baseUrl: server.address, credential: adminToken, accessKey });
  t.after(() => chat.close());
  const website = await chat.listen({ port: 0, host: "127.0.0.1" });
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(website);
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Planner", exact: true }).click();
  await message(page, "Schedule a review");
  const approval = page.getByRole("region", { name: "Schedule follow-up" });
  await approval.getByText("Review draft", { exact: true }).waitFor();
  await approval.getByText("Ask for the current draft.", { exact: true }).waitFor();
  await approval.getByText(/UTC · once/).waitFor();
  await approval.getByRole("button", { name: "Create schedule" }).click();
  await page.getByText("Review scheduled.", { exact: true }).waitFor();
  const client = new HyperbotClient(server.address, adminToken);
  const [schedule] = await client.listSchedules();
  assert.equal(schedule.botId, planner.id);
  assert.equal(schedule.conversationId, (await client.listConversations(planner.id))[0].id);
});

test("the chat preview updates in place and catches up while PersistentAgent is still answering", { timeout: 38_000 }, async (t) => {
  const sendFirst = Promise.withResolvers();
  const sendSecond = Promise.withResolvers();
  const sendOffline = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const model = createServer(async (request, response) => {
    for await (const _ of request) { /* Drain the model request before sending the controlled response. */ }
    const stream = startModelStream(response, { id: "browser-preview", model: "preview-fixture" });
    await sendFirst.promise;
    stream.write({ content: "First part" });
    await sendSecond.promise;
    stream.write({ content: ", second part" });
    await sendOffline.promise;
    stream.write({ content: ", offline content" });
    await finish.promise;
    stream.write({ content: ", done." });
    stream.finish("stop", { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 });
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    sendFirst.resolve();
    sendSecond.resolve();
    sendOffline.resolve();
    finish.resolve();
    await new Promise((resolve) => model.close(resolve));
  });
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0",
    HYPERBOT_MODEL: "preview-fixture", HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`,
    HYPERBOT_MODEL_KEY: "local-fixture",
  }, "Hyperbot worker listening at ");
  const store = new Store(":memory:");
  const base = createApi({
    store, token: adminToken, runtime: new WorkerRuntime(new URL(worker.address), workerToken),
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
    await page.getByLabel("Access key").fill(accessKey);
    await page.getByRole("button", { name: "Continue" }).click();
    const lostCreation = Promise.withResolvers();
    await page.route("**/api/bots", async (route) => {
      const receipt = await route.fetch();
      assert(receipt.ok());
      const { id } = await receipt.json();
      await route.abort();
      lostCreation.resolve(id);
    }, { times: 1 });
    await page.getByRole("button", { name: "New Bot", exact: true }).first().click();
    const creation = page.getByRole("dialog", { name: "New Bot" });
    await creation.getByLabel("Name").fill("Atlas");
    await creation.getByLabel("Bot instructions").fill("Write a multipart answer.");
    await creation.getByRole("button", { name: "Create and chat" }).click();
    const originalBotId = await lostCreation.promise;
    await page.reload();
    await addBot(page, "Atlas", "Write a multipart answer.");
    const [bot] = await client.listBots();
    assert.deepEqual((await client.listBots()).map(({ id }) => id), [originalBotId]);
    await page.getByRole("textbox", { name: "Message" }).waitFor();
    await message(page, "分段回复");
    sendFirst.resolve();
    const preview = page.locator("[data-stream-output]");
    await preview.getByText("First part", { exact: true }).waitFor();
    const firstNode = await preview.elementHandle();
    const [conversation] = await client.listConversations(bot.id);
    const [run] = await client.listRuns(conversation.id);
    assert.equal(run.state, "running");
    const cancel = page.getByRole("button", { name: "Stop task" });
    await cancel.focus();
    sendSecond.resolve();
    await preview.getByText("First part, second part", { exact: true }).waitFor();
    assert(await preview.evaluate((node, original) => node === original, firstNode));
    await cancel.and(page.locator(":focus")).waitFor();

    await context.setOffline(true);
    await page.getByText("Disconnected", { exact: true }).waitFor();
    sendOffline.resolve();
    for await (const event of client.events(run.id, 0, AbortSignal.timeout(8_000))) {
      if (event.type === "run.output_changed" && event.change.delta === ", offline content") break;
    }
    assert.equal(await preview.textContent(), "First part, second part");
    await context.setOffline(false);
    await preview.getByText("First part, second part, offline content", { exact: true }).waitFor();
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
      await returnedPage.locator("[data-stream-output]").getByText("First part, second part, offline content", { exact: true }).waitFor();
      assert.equal(await openingCursor.promise, expectedCursor);
      finish.resolve();
      await client.waitForRun(run.id, undefined, AbortSignal.timeout(8_000));
      connect.resolve();
      for (const tab of [page, returnedPage]) {
        const reply = tab.getByText("First part, second part, offline content, done.", { exact: true });
        await reply.waitFor();
        assert.equal(await reply.count(), 1);
        await tab.locator("[data-stream-output]").waitFor({ state: "hidden" });
      }
      await page.getByRole("button", { name: "Model usage", exact: true }).click();
      const usage = page.getByRole("dialog", { name: "Model usage" });
      await usage.getByText("This month (UTC)", { exact: true }).waitFor();
      const row = usage.getByRole("row", { name: "Atlas 1 10 0" });
      await row.waitFor();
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
    modelCatalog: { async list() { return { defaultModelId: "default-chat", models: [
      { id: "default-chat", acceptsImages: true }, { id: "fast-chat", acceptsImages: false },
    ] }; } },
    runtime: { async execute({ runId, triggerSource }) {
      if (triggerSource === "composio" && firstConnectorAttempt) {
        firstConnectorAttempt = false;
        throw new Error("connector workflow fixture failed before tools");
      }
      return { protocol: 1, runId, output: "The conversation can still run." };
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
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  await addBot(page, "Scout", "Reply to the user.");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Scout settings" });
  await settings.getByRole("tab", { name: "Tools", exact: true }).waitFor();
  assert.equal(await settings.getByRole("tab", { name: "Memory", exact: true }).count(), 0);
  await settings.getByLabel("Display name").fill("Field Scout");
  await settings.getByLabel("Bot instructions").fill("Reply to the user and include the requested format.");
  await settings.getByLabel("Model", { exact: true }).selectOption("fast-chat");
  await settings.getByLabel("Upload avatar").setInputFiles({ name: "scout.png", mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNwN1/1HwAEGQIobSx3vgAAAABJRU5ErkJggg==", "base64") });
  await settings.getByRole("button", { name: "Save profile" }).click();
  await page.getByRole("dialog", { name: "Field Scout settings" }).getByRole("button", { name: "Close" }).click();
  await page.getByRole("heading", { name: "Field Scout", level: 1 }).waitFor();
  await page.waitForFunction(() => document.querySelector(".workspace-name .avatar img")?.naturalWidth === 96);
  const [scout] = await sdk.listBots();
  assert.equal(scout.modelId, "fast-chat");
  const [conversation] = await sdk.listConversations(scout.id);
  const alternate = await sdk.createConversation(scout.id);
  const seeds = await Promise.all([
    sdk.sendMessage(conversation.id, "Review customer tickets", randomUUID()),
    sdk.sendMessage(alternate.id, "Organize release notes", randomUUID()),
  ]);
  await Promise.all(seeds.map(({ id }) => sdk.waitForRun(id, undefined, AbortSignal.timeout(5_000))));
  await page.getByRole("button", { name: "Automations" }).click();
  const automations = page.getByRole("dialog", { name: "Automations" });
  await automations.getByRole("heading", { name: "Webhook" }).waitFor();
  assert.equal(await automations.getByRole("heading", { name: "Schedules" }).count(), 0);
  await automations.getByText("New Webhook", { exact: true }).click();
  const hookForm = automations.locator("#new-hook");
  await hookForm.getByLabel("Name", { exact: true }).fill("Private notification");
  await hookForm.getByLabel("Run Bot").selectOption({ label: "Field Scout" });
  const destinations = hookForm.getByLabel("Deliver to");
  await destinations.selectOption({ label: "Private chat · Review customer tickets · " + conversation.id.slice(0, 8) });
  assert.match(await destinations.locator(`option[value="private:${alternate.id}"]`).textContent(), /Organize release notes/);
  await hookForm.getByLabel("Task instructions").fill("Handle an automation notification");
  assert.equal(await hookForm.getByLabel("Authentication").inputValue(), "bearer");
  const webhookList = "**/api/webhooks";
  let failNextWebhookList = true;
  await page.route(webhookList, (route) => {
    if (route.request().method() !== "GET" || !failNextWebhookList) return route.continue();
    failNextWebhookList = false;
    return route.fulfill({ status: 502, json: { error: "hyperbot_unavailable" } });
  });
  await hookForm.getByRole("button", { name: "Create Webhook" }).click();
  const secret = await automations.getByLabel("Access token (shown once)").inputValue();
  const path = await automations.getByLabel("Trigger path").inputValue();
  await automations.getByText("Credentials issued. The rules list is temporarily unavailable.", { exact: true }).waitFor();
  await automations.getByRole("button", { name: "Refresh automations", exact: true }).click();
  await automations.getByText("Private notification", { exact: true }).waitFor();
  assert.equal((await automations.getByLabel("Access token (shown once)").inputValue()) === secret, true);
  const [rule] = await sdk.listWebhooks();
  assert.deepEqual([rule.conversationId, rule.authentication], [conversation.id, "bearer"]);
  await automations.getByRole("button", { name: "Close" }).click();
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
  await page.getByText("Webhook · Private notification", { exact: true }).waitFor();
  await page.reload();
  const picker = page.getByLabel("Private chat history");
  await picker.selectOption(alternate.id);
  await page.waitForURL("**/#bot/" + scout.id + "/" + alternate.id);
  await page.getByLabel("Chat history", { exact: true }).getByText("Organize release notes", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Automations" }).click();
  const ruleRow = automations.getByRole("listitem").filter({ hasText: "Private notification" });
  await ruleRow.getByText(/Private chat · Review customer tickets/).waitFor();
  await ruleRow.getByRole("button", { name: "Open destination chat", exact: true }).click();
  await page.waitForURL("**/#bot/" + scout.id + "/" + conversation.id);
  await page.getByText("Webhook · Private notification", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Automations" }).click();
  await ruleRow.getByText(/^Latest result · Done ·/).waitFor();
  await automations.getByRole("button", { name: "Run history", exact: true }).click();
  await automations.getByText(eventId, { exact: true }).waitFor();
  await automations.getByText("Rotate access token", { exact: true }).click();
  let firstRotation;
  await page.route(`**/api/webhooks/${rule.id}/rotate-secret`, async (route) => {
    firstRotation = route.request().postDataJSON();
    assert.match(firstRotation.replacement, /^[a-f0-9]{64}$/);
    assert.equal((await route.fetch()).status(), 200);
    await route.abort();
  }, { times: 1 });
  await automations.getByRole("button", { name: "Rotate and revoke old secret" }).click();
  await automations.getByText("Connection lost. Retry when back online.", { exact: true }).waitFor();
  await page.route(`**/api/webhooks/${rule.id}/rotate-secret`, async (route) => {
    assert.deepEqual(route.request().postDataJSON(), firstRotation);
    await route.continue();
  }, { times: 1 });
  failNextWebhookList = true;
  await automations.getByRole("button", { name: "Rotate and revoke old secret" }).click();
  await automations.getByRole("heading", { name: "Webhook secret rotated" }).waitFor();
  const rotated = await automations.getByLabel("Access token (shown once)").inputValue();
  assert.notEqual(rotated, secret);
  assert.equal(rotated, firstRotation.replacement);
  await automations.getByText("Credentials issued. The rules list is temporarily unavailable.", { exact: true }).waitFor();
  await automations.getByRole("button", { name: "Refresh automations", exact: true }).click();
  await automations.getByText("Credentials issued. The rules list is temporarily unavailable.", { exact: true }).waitFor({ state: "hidden" });
  assert.equal((await automations.getByLabel("Access token (shown once)").inputValue()) === rotated, true);
  await page.unroute(webhookList);
  assert.equal((await deliver(secret)).status, 401);
  assert.deepEqual(await (await deliver(rotated)).json(), { runId: receipt.runId, duplicate: true });
  await automations.getByRole("button", { name: "Close" }).click();
  await page.locator("[data-webhook-receipt] input").first().waitFor({ state: "detached" });

  await page.getByRole("button", { name: "Automations" }).click();
  await automations.getByText("New Webhook", { exact: true }).click();
  await hookForm.getByLabel("Name", { exact: true }).fill("Recovered notification");
  await hookForm.getByLabel("Run Bot").selectOption({ label: "Field Scout" });
  await hookForm.getByLabel("Task instructions").fill("Handle a recovered notification");
  const lostWebhook = Promise.withResolvers();
  await page.route(webhookList, async (route) => {
    const accepted = await route.fetch();
    assert(accepted.ok());
    const { rule } = await accepted.json();
    await route.abort();
    lostWebhook.resolve(rule);
  }, { times: 1 });
  await hookForm.getByRole("button", { name: "Create Webhook" }).click();
  const recoveredRule = await lostWebhook.promise;
  await hookForm.getByRole("button", { name: "Create Webhook" }).click();
  await automations.getByRole("heading", { name: "Recovered Webhook" }).waitFor();
  assert.equal(await automations.getByLabel("Trigger path").inputValue(), `/v1/hooks/${recoveredRule.id}`);
  assert.equal(await automations.getByLabel("Access token (shown once)").count(), 0);
  assert.deepEqual((await sdk.listWebhooks()).filter(({ name }) => name === recoveredRule.name), [recoveredRule]);
  const recoveredRow = automations.getByRole("listitem").filter({ hasText: recoveredRule.name });
  await recoveredRow.getByText("Rotate access token", { exact: true }).click();
  await recoveredRow.getByRole("button", { name: "Rotate and revoke old secret" }).click();
  await automations.getByRole("heading", { name: "Webhook secret rotated" }).waitFor();
  assert.match(await automations.getByLabel("Access token (shown once)").inputValue(), /^[a-f0-9]{64}$/);
  await automations.getByRole("button", { name: "Close" }).click();

  const dispatchPath = `**/api/conversations/${conversation.id}/dispatch`;
  await page.route(dispatchPath, async (route) => {
    const accepted = await route.fetch();
    assert.equal(accepted.ok(), true);
    await route.abort();
  }, { times: 1 });
  await message(page, "Continue the private chat");
  await page.getByText("Connection lost. Retry when back online.", { exact: true }).waitFor();
  const originalTurn = (await sdk.listRuns(conversation.id)).find(({ input }) => input === "Continue the private chat");
  assert(originalTurn);
  await page.reload();
  await page.getByText("Continue the private chat", { exact: true }).waitFor();
  const replayed = page.waitForResponse((response) => response.url().endsWith(`/conversations/${conversation.id}/dispatch`));
  await message(page, "Continue the private chat");
  const { runs: replayedRuns } = await (await replayed).json();
  assert.deepEqual(replayedRuns.map(({ id }) => id), [originalTurn.id]);
  assert.equal((await sdk.conversationMessages(conversation.id)).filter(({ text }) => text === "Continue the private chat").length, 1);
  await page.getByText("The conversation can still run.", { exact: true }).nth(1).waitFor();
  await page.waitForFunction(() => document.querySelector("#message-text")?.value === "");
  const nextReceipt = page.waitForResponse((response) => response.url().endsWith(`/conversations/${conversation.id}/dispatch`));
  await message(page, "Continue the private chat");
  assert.notEqual((await (await nextReceipt).json()).runs[0].id, originalTurn.id);
  await page.getByRole("button", { name: "Automations" }).click();
  await automations.getByRole("tab", { name: "App events", exact: true }).click();
  await automations.getByText("Subscribe to app events", { exact: true }).click();
  const triggerForm = automations.locator("#new-trigger");
  const [account] = await sdk.listConnections();
  await triggerForm.getByLabel("Connected account").selectOption(account.id);
  await triggerForm.getByLabel("Event type").selectOption(triggerSlug);
  await triggerForm.getByLabel("Event configuration (JSON)").fill('{"owner":"demo","repo":"updates"}');
  await triggerForm.getByLabel("Name", { exact: true }).fill("Commit notification");
  await triggerForm.getByLabel("Run Bot").selectOption({ label: "Field Scout" });
  await triggerForm.getByLabel("Task instructions").fill("Summarize this commit.");
  const lostTrigger = Promise.withResolvers();
  await page.route("**/api/connector-triggers", async (route) => {
    const response = await route.fetch();
    assert(response.ok());
    const rule = await response.json();
    await route.abort();
    lostTrigger.resolve(rule);
  }, { times: 1 });
  await triggerForm.getByRole("button", { name: "Subscribe" }).click();
  const committedTrigger = await lostTrigger.promise;
  await triggerForm.getByRole("button", { name: "Subscribe" }).click();
  const triggerRow = automations.getByRole("listitem").filter({ hasText: "Commit notification" });
  await triggerRow.getByText(triggerSlug, { exact: true }).waitFor();
  const [trigger] = await sdk.listConnectorTriggers();
  assert.deepEqual(await sdk.listConnectorTriggers(), [committedTrigger]);
  assert.equal(createdTriggers, 1);
  assert.deepEqual([trigger.conversationId, trigger.trigger], [null, triggerSlug]);
  await triggerRow.getByRole("button", { name: "Run history" }).click();
  await triggerRow.getByText("No runs yet.", { exact: true }).waitFor();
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
  await automations.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "Automations" }).click();
  await automations.getByRole("tab", { name: "App events", exact: true }).click();
  await triggerRow.getByText(/^Latest result · Execution failed ·/).waitFor();
  for (let index = 1; index <= 11; index++) await sendCommit("msg_newer_commit_" + index);
  await triggerRow.getByRole("button", { name: "Run history" }).click();
  await triggerRow.getByText("msg_newer_commit_11", { exact: true }).waitFor();
  assert.equal(await triggerRow.getByRole("button", { name: "Open task" }).count(), 10);
  assert.equal(await triggerRow.getByText(externalId, { exact: true }).count(), 0);
  await triggerRow.getByRole("button", { name: "Show more", exact: true }).press("Enter");
  const older = triggerRow.locator(".history p").filter({ hasText: externalId });
  await older.getByText("The worker reported a failure.", { exact: false }).waitFor();
  assert.equal(await triggerRow.getByRole("button", { name: "Open task" }).count(), 12);
  assert.match(await page.locator(":focus").textContent(), /msg_newer_commit_1\b/);
  await page.route("**/api/runs/" + runId + "/retry-automation", async (route) => {
    const response = await route.fetch();
    assert.equal(response.ok(), true);
    await sendCommit("msg_newer_commit_12");
    await route.fulfill({ response });
  }, { times: 1 });
  await older.getByRole("button", { name: "Retry task" }).click();
  await older.getByRole("button", { name: "Retry task" }).waitFor({ state: "hidden" });
  const openRetried = older.getByRole("button", { name: "Open task" });
  await openRetried.waitFor();
  assert.equal(await triggerRow.getByRole("button", { name: "Open task" }).count(), 13);
  assert.equal(await openRetried.evaluate((element) => document.activeElement === element), true);
  assert.equal((await sdk.waitForRun(runId, undefined, AbortSignal.timeout(5_000))).attempt, 1);
  assert.deepEqual((await sdk.connectorTriggerHistory(trigger.id)).filter((entry) => entry.eventId === externalId)
    .map((entry) => [entry.eventId, entry.runId, entry.runState]), [[externalId, runId, "succeeded"]]);
  await openRetried.click();
  const finished = page.getByRole("dialog", { name: "Field Scout", exact: true });
  await finished.getByText("The conversation can still run.", { exact: true }).waitFor();
  await finished.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "Automations" }).click();
  await automations.getByRole("tab", { name: "App events", exact: true }).click();
  await triggerRow.getByRole("button", { name: "Disable" }).click();
  await triggerRow.getByText(/· Disabled$/).waitFor();
  await triggerRow.getByText("Disabled locally. Waiting for Composio confirmation.", { exact: true }).waitFor();
  await automations.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "Automations" }).click();
  await automations.getByRole("tab", { name: "App events", exact: true }).click();
  const retryDisable = triggerRow.getByRole("button", { name: "Retry remote disable", exact: true });
  await retryDisable.click();
  await retryDisable.waitFor({ state: "hidden" });
  assert.deepEqual(disabledTriggers, ["ti_browser_github", "ti_browser_github"]);

  await automations.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "Connected apps" }).click();
  const connections = page.getByRole("dialog", { name: "Connected apps" });
  await connections.getByRole("button", { name: "Disconnect account" }).click();
  await connections.getByText("No connected accounts yet.", { exact: true }).waitFor();
  await connections.getByText("Local access was revoked. Check Composio to confirm the remote account was disconnected.", { exact: true }).waitFor();
  assert.equal((await sdk.listConnections())[0].status, "revoked");
  await connections.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "Connected apps" }).click();
  const retryRevocation = connections.getByRole("button", { name: "Retry remote revocation", exact: true });
  await retryRevocation.click();
  await retryRevocation.waitFor({ state: "hidden" });
  await connections.getByText("Account disconnected. Remote revocation confirmed.", { exact: true }).waitFor();
  assert.equal(remoteRevocationAttempts, 2);
  assert.equal((await sdk.listConnections())[0].remoteRevocation, "confirmed");
  await connections.getByRole("button", { name: "Get authorization link", exact: true }).click();
  const authorizeLink = connections.getByRole("link", { name: "Open authorization page", exact: true });
  assert.equal(await authorizeLink.getAttribute("href"), "https://connect.example.test/browser-authorization");
  const refreshLink = connections.getByRole("button", { name: "Refresh after authorizing", exact: true });
  const checkedLink = page.waitForResponse((response) => new URL(response.url()).pathname.startsWith("/api/connections/link/"));
  await refreshLink.click();
  assert.deepEqual(await (await checkedLink).json(), { status: "pending" });
  await connections.getByText("Waiting for authorization.", { exact: true }).waitFor();
  assert.equal(await authorizeLink.getAttribute("href"), "https://connect.example.test/browser-authorization");
  const callback = new URL(authorizationCallback);
  callback.searchParams.set("status", "success");
  callback.searchParams.set("connected_account_id", "ca_browser_second");
  assert.equal((await fetch(new URL(callback.pathname + callback.search, address))).status, 200);
  await refreshLink.click();
  await connections.getByText("Authorization complete. Account connected.", { exact: true }).waitFor();
  await connections.getByRole("button", { name: "Disconnect account", exact: true }).waitFor();
  assert.equal(await authorizeLink.count(), 0);
  assert.equal((await sdk.listConnections()).filter(({ status }) => status === "active").length, 1);
  await connections.getByRole("button", { name: "Close" }).click();

  const shared = await admin.createBot("Shared Scout", "Available in the recipient's app.");
  await admin.shareBot(shared.id, app.id, user.id);
  await page.reload();
  await page.getByRole("button", { name: "Shared Scout", exact: true }).click();
  await page.getByRole("heading", { name: "Shared Scout", exact: true, level: 1 }).waitFor();
  await page.getByText("Shared Bot", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Settings", exact: true }).count(), 0);
  await message(page, "and share it Bot Start a private chat");
  await page.getByText("The conversation can still run.", { exact: true }).waitFor();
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
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0",
    HYPERBOT_MODEL: "chat-fixture", HYPERBOT_MODEL_URL: model.base, HYPERBOT_MODEL_KEY: "local-fixture",
    HYPERBOT_MODEL_ACCEPTS_IMAGES: "1",
  }, "Hyperbot worker listening at ");
  const store = new Store(":memory:", undefined, {
    id: "chat-publisher", version: "1",
    publish(publication, commit) {
      if (publication.kind === "message" && publication.delivery.attempts === 0
        && ["Quill I took over and finished publishing.", "The weekday briefing was delivered."].includes(publication.text)) {
        throw new Error("First handoff delivery unavailable");
      }
      if (publication.kind === "artifact" && publication.delivery.attempts === 0) {
        throw new Error("First file delivery unavailable");
      }
      return commit();
    },
  });
  let steeringGrant;
  const base = await createDesktopTestApi({
    store, token: adminToken, runtime: new WorkerRuntime(new URL(worker.address), workerToken),
    steeringPolicy: { id: "browser-steering-fixture", version: "1", permits: (scope) => !!steeringGrant
      && scope.userId === steeringGrant.userId && scope.botId === steeringGrant.botId && scope.appId === steeringGrant.appId },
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
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("heading", { name: "Start a conversation" }).waitFor();
  assert(!String(await page.content()).includes(credential));

  await addBot(page, "Atlas", "You are Atlas. Collect and verify input.");
  const atlas = (await userClient.listBots()).find(({ name }) => name === "Atlas");
  steeringGrant = { botId: atlas.id, userId: user.id, appId: appEntry.id };
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Atlas settings" });
  await settings.getByRole("tab", { name: "Tools", exact: true }).click();
  for (const toolName of ["Ask the user", "Deliver a text file", "Request human takeover"]) {
    await settings.getByRole("checkbox", { name: new RegExp(toolName) }).check();
  }
  await settings.getByRole("tab", { name: "Memory", exact: true }).click();
  await settings.getByLabel("New memory").fill("Start with a summary");
  await settings.getByRole("button", { name: "Save memory" }).click();
  await settings.getByText("Start with a summary", { exact: true }).waitFor();
  await settings.getByRole("button", { name: "Edit", exact: true }).click();
  await settings.getByLabel("Edit memory").fill("List the key findings first");
  await settings.getByLabel("Visibility").selectOption("shared");
  await settings.getByLabel("Tags (comma-separated)").fill("Release notes\uff0cWriting");
  await settings.getByRole("button", { name: "Save changes" }).click();
  await settings.getByText("List the key findings first", { exact: true }).waitFor();
  await settings.getByText("Available in the bot’s groups · Release notes · Writing", { exact: true }).waitFor();
  const [note] = await userClient.listMemories(atlas.id);
  await assert.rejects(peerClient.memoryHistory(atlas.id, note.id), { status: 404 });
  const revised = await userClient.updateMemory(atlas.id, note.id, { text: "Lead with findings and sources", expectedVersion: note.version });
  await settings.getByRole("button", { name: "Delete", exact: true }).click();
  await settings.getByText(revised.text, { exact: true }).waitFor();
  await settings.getByText("This memory was updated elsewhere. Review the latest version and try again.", { exact: true }).waitFor();
  assert.equal((await userClient.listMemories(atlas.id))[0]?.version, revised.version);
  await settings.getByRole("button", { name: "Revision history", exact: true }).click();
  await settings.getByText("Create · Manual", { exact: true }).waitFor();
  assert.equal(await settings.getByText("Update · Manual", { exact: true }).count(), 2);
  await settings.getByRole("button", { name: "Delete", exact: true }).click();
  await settings.getByText("No saved memories yet.", { exact: true }).waitFor();
  await settings.getByRole("button", { name: "Close" }).click();
  await message(page, "Generate a briefing");
  await page.getByRole("region", { name: "Your answer is needed" }).waitFor();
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
  await page.getByText("What file format should I use?", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Add instruction" }).click();
  const steering = page.getByRole("dialog", { name: "Add instruction" });
  const instruction = "Please include the verified figures.";
  await steering.getByLabel("Instruction", { exact: true }).fill(instruction);
  await steering.getByRole("button", { name: "Send instruction" }).click();
  await steering.getByText("Queued", { exact: false }).waitFor();
  const [queuedInstruction] = await userClient.runSteering(run.id);
  assert.deepEqual([queuedInstruction.text, queuedInstruction.status], [instruction, "pending"]);
  await steering.getByRole("button", { name: "Close", exact: true }).click();
  await page.getByRole("button", { name: "Markdown", exact: true }).click();
  const approval = page.getByRole("region", { name: "Approval required" });
  await approval.getByRole("button", { name: "Allow once" }).waitFor();
  assert.equal((await userClient.runSteering(run.id))[0].status, "received");
  await page.screenshot({ path: join(output, "desktop-approval.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await approval.getByRole("button", { name: "Allow once" }).evaluate((button) => button.scrollIntoView({ block: "nearest" }));
  await page.screenshot({ path: join(output, "mobile-approval.png") });
  await page.setViewportSize({ width: 1320, height: 900 });

  // Resolve from a second SDK client while the UI stream is offline.
  await context.setOffline(true);
  await page.getByText("Disconnected", { exact: true }).waitFor();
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
  assert.equal(await page.getByText("The briefing was delivered.", { exact: true }).count(), 0);
  // The terminal event has already advanced the stream cursor, but its snapshot could not load.
  await context.setOffline(true);
  await page.getByText("Disconnected", { exact: true }).waitFor();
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
  await page.getByText("The briefing was delivered.", { exact: true }).waitFor({ timeout: 35_000 });
  const reconnectMs = Math.round(performance.now() - reconnectStarted);
  assert(reconnectCursors.length >= 2);
  assert(Number(reconnectCursors[0]) > 0);
  assert.equal(reconnectCursors[1], reconnectCursors[0]);
  await page.unroute(eventsPath);
  assert.equal(await page.getByText("Generate a briefing", { exact: true }).count(), 1);
  assert.equal(await page.getByText("The briefing was delivered.", { exact: true }).count(), 1);
  const download = page.waitForEvent("download");
  await page.getByRole("link", { name: /Team briefing/ }).click();
  const file = await download;
  assert.equal(file.suggestedFilename(), "Team briefing.md");
  assert.equal(await readFile(await file.path(), "utf8"), "# Team briefing\nDone.\n");
  const recalled = await userClient.sendMessage(conversation.id, "Remember: verify the sources before delivery", randomUUID());
  assert.equal((await userClient.waitForRun(recalled.id, undefined, AbortSignal.timeout(8_000))).output, "Saved to private memory.");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await settings.getByRole("tab", { name: "Memory", exact: true }).click();
  await settings.getByRole("button", { name: "Revision history", exact: true }).click();
  await settings.getByText("Create · Private chat instruction", { exact: true }).waitFor();
  await settings.getByRole("button", { name: "Open source task", exact: true }).click();
  const sourceTurn = page.locator(`[data-run-anchor="${recalled.id}"]`);
  await settings.waitFor({ state: "hidden" });
  await sourceTurn.getByText("Remember: verify the sources before delivery", { exact: true }).waitFor();
  await sourceTurn.and(page.locator(":focus")).waitFor();
  const [traced] = await userClient.listMemories(atlas.id);
  await userClient.deleteMemory(atlas.id, traced.id, traced.version);
  await writePerformanceReport(join(output, "performance.json"), {
    browser: browser.version(), persistedQuestionToVisibleMs: questionVisibleAt - questionPersistedAt,
    gatewayRecoveryToVisibleFinalResultMs: reconnectMs,
  });

  const priorReply = page.locator(".message-content").filter({ has: page.getByText("The briefing was delivered.", { exact: true }) });
  await priorReply.getByRole("button", { name: "Quote message", exact: true }).click();
  const composer = page.locator("#composer");
  await composer.getByText("The briefing was delivered.", { exact: true }).waitFor();
  await composer.getByRole("button", { name: "Remove quote" }).click();
  assert.equal(await composer.getByText("The briefing was delivered.", { exact: true }).count(), 0);
  await priorReply.getByRole("button", { name: "Quote message", exact: true }).click();
  await message(page, "Save this reply");
  await page.getByRole("button", { name: "Go to quoted message" }).click();
  await page.waitForFunction(() => document.activeElement?.querySelector(".message-text")?.textContent === "The briefing was delivered.");
  await page.reload();
  await page.getByRole("button", { name: "Go to quoted message" }).waitFor();
  assert(model.requests.some((history) => history.some(({ content }) => {
    if (typeof content !== "string" || !content.startsWith("{")) return false;
    const input = JSON.parse(content);
    return input.current_request === "Save this reply" && input.quoted_message?.text === "The briefing was delivered.";
  })));

  await addBot(page, "Quill", "You are Quill. Deliver the handoff.");
  await page.getByRole("button", { name: "New group" }).click();
  const groupForm = page.getByRole("dialog", { name: "New group" });
  await groupForm.getByLabel("Name").fill("Briefing team");
  await groupForm.getByRole("button", { name: "Create group" }).click();
  const members = page.getByRole("dialog", { name: "Group members" });
  for (const name of ["Atlas", "Quill"]) {
    await members.getByLabel("Add Bot").selectOption({ label: name });
    await members.locator("#add-bot").getByRole("button", { name: "Add" }).click();
    await members.getByRole("button", { name: `Remove ${name}` }).waitFor();
  }
  await members.getByLabel("Person or service principal ID").fill(other.id);
  await members.locator("#add-human").getByRole("button", { name: "Add" }).click();
  await members.getByRole("button", { name: "Remove Bob" }).waitFor();
  await members.getByLabel("Person or service principal ID").fill(service.id);
  await members.locator("#add-human").getByRole("button", { name: "Add" }).click();
  await members.getByRole("listitem").filter({ hasText: "Report service" }).getByText("Service principal", { exact: true }).waitFor();
  await members.getByRole("button", { name: "Close" }).click();
  const [serviceGroup] = await serviceClient.listGroups();
  await serviceClient.postGroupMessage(serviceGroup.id, { input: "Message from the test service principal" }, "service-source");
  const serviceMessage = page.locator("article").filter({ hasText: "Message from the test service principal" });
  await serviceMessage.getByText("Service principal", { exact: true }).waitFor();

  const peerBrowser = await browser.newContext();
  try {
    const peerPage = await peerBrowser.newPage();
    await peerPage.goto(website);
    await peerPage.getByLabel("Access key").fill(peerKey);
    await peerPage.getByRole("button", { name: "Continue" }).click();
    await peerPage.getByRole("heading", { name: "Briefing team", exact: true, level: 1 }).waitFor();
    const overview = await (await peerPage.request.get(`${website}/api/overview`)).json();
    assert.deepEqual([overview.user.id, overview.bots], [other.id, []]);
    assert.equal((await peerPage.request.get(`${website}/api/bots/${atlas.id}/conversations`)).status(), 404);
    await message(peerPage, "Bob A message from the same chat plugin");
    const bobMessage = page.locator("article").filter({ hasText: "Bob A message from the same chat plugin" });
    await bobMessage.getByText("Bob", { exact: true }).waitFor();
    const sent = (await peerClient.listGroupMessages(serviceGroup.id)).find(({ text }) => text === "Bob A message from the same chat plugin");
    assert.equal(sent.authorId, other.id);
    assert(!String(await peerPage.content()).includes(peerCredential));

    const quill = (await userClient.listBots()).find(({ name }) => name === "Quill");
    await peerPage.getByRole("textbox", { name: "Message" }).press("@");
    const quillMention = peerPage.getByRole("checkbox", { name: "Quill", exact: true });
    await quillMention.check();
    await userClient.removeGroupMember(serviceGroup.id, "bot", quill.id);
    await quillMention.waitFor({ state: "detached" });
    assert.equal(await peerPage.locator("#composer").getByText("@Quill", { exact: true }).count(), 0);
    await userClient.addGroupMember(serviceGroup.id, "bot", quill.id);
    await quillMention.waitFor();
    assert.equal(await quillMention.isChecked(), false);
    await peerPage.getByRole("button", { name: "Done", exact: true }).click();

    const [cookie] = (await peerBrowser.cookies(website)).filter(({ name }) => name === "hyperbot_chat_session");
    assert(cookie.httpOnly);
    const headers = { cookie: `${cookie.name}=${cookie.value}` };
    const { eventCursor } = await peerClient.groupChat(serviceGroup.id);
    const feed = await fetch(`${website}/api/groups/${serviceGroup.id}/events?cursor=${eventCursor}`, { headers, signal: AbortSignal.timeout(6_000) });
    assert.equal(feed.status, 200);
    const reader = feed.body.getReader();
    assert.equal((await reader.read()).done, false);
    await peerPage.getByRole("button", { name: "Sign out" }).click();
    await peerPage.getByRole("heading", { name: "Sign in to chat" }).waitFor();
    assert.equal((await reader.read()).done, true);
    assert.equal((await fetch(`${website}/api/overview`, { headers })).status, 401);

    await peerPage.getByLabel("Access key").fill(peerKey);
    await peerPage.getByRole("button", { name: "Continue" }).click();
    await peerPage.getByRole("heading", { name: "Briefing team", exact: true, level: 1 }).waitFor();
    await admin.revokeAppCredential(appEntry.id, peerRegistration.credential.id);
    const revoked = await peerPage.request.get(`${website}/api/overview`);
    assert.equal(revoked.status(), 401);
    assert.deepEqual(await revoked.json(), { error: "sign_in_required" });
    assert.equal((await (await page.request.get(`${website}/api/overview`)).json()).user.id, user.id);
  } finally { await peerBrowser.close(); }

  await userClient.createGroup("Run Bot Group without membership");
  await page.reload();
  await page.getByRole("button", { name: "Automations" }).click();
  const automations = page.getByRole("dialog", { name: "Automations" });
  await automations.getByText("New schedule", { exact: true }).click();
  const scheduleForm = automations.locator("#new-schedule");
  await scheduleForm.getByLabel("Name", { exact: true }).fill("Weekday handoff");
  await scheduleForm.getByLabel("Run Bot").selectOption({ label: "Atlas" });
  await scheduleForm.getByLabel("Deliver to").selectOption({ label: "Briefing team" });
  assert.deepEqual(await scheduleForm.getByLabel("Deliver to").evaluate((select) =>
    [...select.options].filter(({ value }) => value.startsWith("group:")).map(({ text }) => text)), ["Briefing team"]);
  await scheduleForm.getByLabel("Handoff Bot").selectOption({ label: "Quill" });
  await scheduleForm.getByLabel("Task instructions").fill("Write a morning briefing");
  await scheduleForm.getByLabel("Start time").fill("2099-12-29T08:00");
  await scheduleForm.getByLabel("Repeat").selectOption("weekdays");
  const lostSchedule = Promise.withResolvers();
  await page.route("**/api/schedules", async (route) => {
    const response = await route.fetch();
    assert(response.ok());
    const created = await response.json();
    await route.abort();
    lostSchedule.resolve(created);
  }, { times: 1 });
  await scheduleForm.getByRole("button", { name: "Create schedule" }).click();
  const committedSchedule = await lostSchedule.promise;
  await scheduleForm.getByRole("button", { name: "Create schedule" }).click();
  await automations.getByText("Weekday handoff", { exact: true }).waitFor();
  const schedules = await userClient.listSchedules();
  assert.deepEqual(schedules, [committedSchedule]);
  const [schedule] = schedules;
  assert.equal(schedule.handoffBotId, (await userClient.listBots()).find(({ name }) => name === "Quill").id);
  await automations.getByRole("button", { name: "Close" }).click();
  const field = page.getByRole("textbox", { name: "Message" });
  await field.focus();
  await field.press("@");
  await page.getByRole("checkbox", { name: "Atlas", exact: true }).check();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await page.locator("#composer").getByLabel("Handoff Bot").selectOption({ label: "Quill" });
  await message(page, "Start a group handoff");
  const pendingReply = page.locator("[data-pending-reply]").getByText("Quill I took over and finished publishing.", { exact: true });
  await pendingReply.waitFor();
  await page.getByText("Group reply · pending delivery", { exact: true }).waitFor();
  const { id: briefingGroupId } = (await userClient.listGroups()).find(({ name }) => name === "Briefing team");
  const { pendingDeliveries: [pendingDelivery] } = await userClient.groupChat(briefingGroupId, undefined, { includePendingDeliveries: true });
  await Promise.all(Array.from({ length: 9 }, async (_, index) => {
    const { runs: [run] } = await userClient.postGroupMessage(briefingGroupId,
      { input: `Follow-up briefing ${index}`, mentionedBotIds: [atlas.id] }, randomUUID());
    await userClient.waitForRun(run.id, undefined, AbortSignal.timeout(12_000));
  }));
  const receiptsPath = `**/api/runs/${pendingDelivery.runId}/deliveries`;
  await page.route(receiptsPath, (route) => route.abort());
  try {
    await page.reload();
    await pendingReply.waitFor();
    await page.getByRole("button", { name: "Retry delivery", exact: true }).click();
    await page.locator("[data-message-id] > .message-text").filter({ hasText: /^Quill I took over and finished publishing.$/ }).waitFor();
    await pendingReply.waitFor({ state: "hidden" });
    assert.equal(await page.getByText("Quill I took over and finished publishing.", { exact: true }).count(), 1);
  } finally { await page.unroute(receiptsPath); }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByText("Quill I took over and finished publishing.", { exact: true }).evaluate((reply) => reply.scrollIntoView({ block: "nearest" }));
  await page.screenshot({ path: join(output, "mobile-handoff.png") });
  await page.setViewportSize({ width: 1320, height: 900 });
  await page.screenshot({ path: join(output, "desktop-handoff.png") });
  await page.reload();
  await page.getByText("Quill I took over and finished publishing.", { exact: true }).waitFor();
  assert.equal(await page.getByText("Quill I took over and finished publishing.", { exact: true }).count(), 1);

  await page.locator("#mentions > summary").click();
  await page.getByRole("checkbox", { name: "Atlas", exact: true }).check();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await message(page, "Open the computer");
  const takeover = page.getByRole("region", { name: "Computer takeover needed" });
  await takeover.getByRole("button", { name: "Open computer and take over" }).click();
  const desktop = page.getByRole("dialog", { name: "Atlas's computer" });
  await desktop.getByRole("button", { name: "Take over", exact: true }).click();
  await desktop.getByRole("img", { name: "Bot computer screen" }).waitFor();
  captureUnavailable = true;
  await desktop.getByText("The desktop view is currently unavailable.", { exact: true }).waitFor();
  assert.equal(await desktop.getByRole("img", { name: "Bot computer screen" }).count(), 0);
  assert.equal(await desktop.getByRole("textbox", { name: "Send text to computer" }).count(), 0);
  assert.equal(await desktop.getByRole("button", { name: "Return computer" }).isEnabled(), true);
  assert.equal(inputs.length, 0);

  await context.setOffline(true);
  await desktop.getByText("Disconnected", { exact: true }).waitFor();
  captureUnavailable = false;
  await context.setOffline(false);
  await desktop.getByRole("img", { name: "Bot computer screen" }).waitFor();
  await desktop.getByRole("textbox", { name: "Send text to computer" }).fill("Browser acceptance test");
  await desktop.getByRole("button", { name: "Input", exact: true }).click();
  const deadline = AbortSignal.timeout(10_000);
  while (inputs.length === 0) await sleep(80, undefined, { signal: deadline });
  assert.deepEqual(inputs[0].event, { type: "text", text: "Browser acceptance test" });
  await page.screenshot({ path: join(output, "desktop-computer.png") });
  await desktop.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "Atlas", exact: true }).click();
  await page.getByRole("button", { name: "Computer", exact: true }).click();
  await desktop.getByText("This computer is under takeover elsewhere.", { exact: false }).waitFor();
  assert.equal(await desktop.getByRole("button", { name: "Take over", exact: true }).isDisabled(), true);
  assert.equal(await desktop.getByRole("button", { name: "Return computer" }).count(), 0);
  assert.equal(await desktop.getByRole("textbox", { name: "Send text to computer" }).count(), 0);
  await desktop.getByRole("button", { name: "Close" }).click();

  await page.getByRole("button", { name: "Briefing team", exact: true }).click();
  const pendingTakeover = (await userClient.listActions()).find(({ kind }) => kind === "takeover");
  assert(pendingTakeover);
  await takeover.getByRole("button", { name: "Open computer and take over" }).click();
  await desktop.getByRole("button", { name: "Return computer" }).waitFor();

  // A second open tab can request a fresh lease for the same pending action.
  const secondTab = await context.newPage();
  await secondTab.goto(page.url());
  await secondTab.getByRole("region", { name: "Computer takeover needed" }).getByRole("button", { name: "Open computer and take over" }).click();
  await secondTab.getByRole("dialog", { name: "Atlas's computer" }).getByRole("button", { name: "Take over", exact: true }).click();
  await secondTab.getByRole("button", { name: "Return computer" }).waitFor();
  await desktop.getByRole("button", { name: "Take over", exact: true }).waitFor();
  assert.equal(await desktop.getByRole("textbox", { name: "Send text to computer" }).count(), 0);
  await secondTab.close();

  await page.setViewportSize({ width: 390, height: 844 });
  await desktop.getByRole("button", { name: "Take over", exact: true }).click();
  await desktop.getByRole("img", { name: "Bot computer screen" }).waitFor();
  await desktop.getByRole("button", { name: "Return computer" }).waitFor();
  await page.screenshot({ path: join(output, "mobile-computer.png") });
  await desktop.getByRole("button", { name: "Return computer" }).click();
  await desktop.waitFor({ state: "hidden" });
  await page.setViewportSize({ width: 1320, height: 900 });
  await page.getByText("Computer returned. The task continued to completion.", { exact: true }).waitFor();
  const returnedRun = await userClient.waitForRun(pendingTakeover.runId, undefined, AbortSignal.timeout(8_000));
  assert.equal(returnedRun.state, "succeeded");
  assert.equal(inputs.length, 1);
  assert(model.requests.some((history) => JSON.stringify(history).includes("data:image/png;base64,")));

  await page.locator("#mentions > summary").click();
  await page.getByRole("checkbox", { name: "Atlas", exact: true }).check();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await message(page, "Generate a briefing");
  await page.getByRole("button", { name: "Markdown", exact: true }).click();
  await page.getByRole("region", { name: "Approval required" }).getByRole("button", { name: "Allow once" }).click();
  await page.getByRole("button", { name: "Share with the group" }).waitFor();
  const group = (await peerClient.listGroups())[0];
  const { runs } = await peerClient.groupChat(group.id);
  const publishedRun = runs.find(({ run }) => run.input === "Generate a briefing").run;
  const [unpublished] = await userClient.listArtifacts(publishedRun.id);
  const deliveryApp = await admin.createApplication("Delivery client", ["groups"]);
  const deliveryClient = new HyperbotClient(baseUrl, await admin.issueAppCredential(deliveryApp.id, user.id));
  const retryFile = page.getByRole("button", { name: "Retry delivery Team briefing.md", exact: true });
  const fileReceiptsPath = `**/api/runs/${publishedRun.id}/deliveries`;
  await page.route(fileReceiptsPath, (route) => route.abort());
  try {
    await assert.rejects(deliveryClient.publishArtifact(unpublished.id), { status: 503, code: "result_delivery_pending" });
    await retryFile.waitFor();
  } finally { await page.unroute(fileReceiptsPath); }
  const pendingFile = (await userClient.listResultDeliveries(publishedRun.id)).find(({ artifactId }) => artifactId === unpublished.id);
  assert.equal(pendingFile?.status, "pending");
  await assert.rejects(peerClient.downloadArtifact(unpublished.id), { status: 404 });
  await page.reload();
  await retryFile.click();
  await retryFile.waitFor({ state: "hidden" });
  await page.getByText("Shared", { exact: true }).waitFor();
  const [fileDelivery] = (await userClient.listResultDeliveries(publishedRun.id)).filter(({ artifactId }) => artifactId === unpublished.id);
  assert.deepEqual([fileDelivery.id, fileDelivery.status, fileDelivery.attempts], [pendingFile.id, "published", 2]);
  const [published] = await peerClient.listArtifacts(publishedRun.id);
  assert.equal(published.published, true);
  assert.equal(await (await peerClient.downloadArtifact(published.id)).text(), "# Team briefing\nDone.\n");
  await page.getByRole("button", { name: "Group files", exact: true }).click();
  const files = page.getByRole("dialog", { name: "Group files" });
  await page.setViewportSize({ width: 390, height: 844 });
  const previewButton = files.getByRole("button", { name: `Preview ${published.name}`, exact: true });
  await page.route(`**/api/artifacts/${published.id}/preview`, (route) =>
    route.fulfill({ status: 502, json: { error: "hyperbot_unavailable" } }), { times: 1 });
  await previewButton.press("Enter");
  const failedPreview = page.getByRole("dialog", { name: "File preview" });
  await failedPreview.getByText("Could not reach the Hyperbot server. Check that it is running.", { exact: true }).waitFor();
  const recoveryDownload = page.waitForEvent("download");
  await failedPreview.getByRole("link", { name: "Download file" }).click();
  const recoveredFile = await recoveryDownload;
  assert.equal(recoveredFile.suggestedFilename(), published.name);
  assert.equal(await readFile(await recoveredFile.path(), "utf8"), "# Team briefing\nDone.\n");
  await failedPreview.getByRole("button", { name: "Retry preview" }).press("Enter");
  const preview = page.getByRole("dialog", { name: published.name, exact: true });
  await preview.getByRole("link", { name: "Download file" }).waitFor();
  assert.equal(await preview.locator("pre").textContent(), "# Team briefing\nDone.\n");
  assert((await preview.boundingBox()).width <= 390);
  await page.screenshot({ path: join(output, "mobile-artifact-preview.png") });
  await page.keyboard.press("Escape");
  await preview.waitFor({ state: "hidden" });
  await files.waitFor({ state: "visible" });
  assert(await previewButton.evaluate((button) => button === document.activeElement));
  await page.setViewportSize({ width: 1320, height: 900 });
  await files.getByRole("button", { name: `Reference ${published.name}`, exact: true }).click();
  const removeReference = page.getByRole("button", { name: `Remove reference ${published.name}` });
  await removeReference.click();
  const fileMessages = (await peerClient.listGroupMessages(group.id)).filter(({ source, artifacts }) =>
    source === "artifact" && artifacts?.some(({ id }) => id === published.id));
  assert.equal(fileMessages.length, 1);
  const inlineFile = page.locator(`[data-message-id="${fileMessages[0].id}"]`);
  await inlineFile.getByRole("button", { name: `Reference ${published.name}`, exact: true }).press("Enter");
  await removeReference.waitFor();
  assert(await page.locator("#message-text").evaluate((input) => document.activeElement === input));
  await serviceMessage.getByRole("button", { name: "Quote message", exact: true }).click();
  await composer.getByText("Message from the test service principal", { exact: true }).waitFor();
  await message(page, "Review this briefing");
  await page.getByText("Review this briefing", { exact: true }).waitFor();
  const referenced = (await peerClient.listGroupMessages(group.id)).find(({ text }) => text === "Review this briefing");
  assert.deepEqual(referenced.artifacts.map(({ id }) => id), [published.id]);
  assert.equal(referenced.replyTo.text, "Message from the test service principal");

  const olderDispatch = await userClient.postGroupMessage(group.id,
    { input: "Generate a briefing", mentionedBotIds: [atlas.id] }, randomUUID());
  const [olderRun] = olderDispatch.runs;
  const olderDeadline = AbortSignal.timeout(10_000);
  while (!(await userClient.listActions(olderRun.id)).length) await sleep(40, undefined, { signal: olderDeadline });
  for (let index = 1; index <= 61; index++) {
    const latest = await userClient.postGroupMessage(group.id, { input: `Follow-up chat ${index}` }, randomUUID());
    assert.deepEqual(latest.runs, []);
  }
  assert(!(await userClient.groupChat(group.id)).messages.some(({ id }) => id === olderDispatch.message.id));
  await page.reload();
  await page.getByRole("button", { name: /Needs attention\s*1/ }).click();
  await page.getByRole("dialog", { name: "Needs attention" }).getByRole("button", { name: "Open task" }).click();
  const located = page.getByRole("region", { name: "Earlier task message" });
  await located.locator(`[data-message-id="${olderDispatch.message.id}"]`).waitFor();
  await page.getByText("Follow-up chat 61", { exact: true }).waitFor();
  await located.getByRole("button", { name: "Markdown", exact: true }).click();
  await located.getByRole("button", { name: "Allow once" }).click();
  assert.equal((await userClient.waitForRun(olderRun.id, undefined, AbortSignal.timeout(10_000))).state, "succeeded");
  await located.getByRole("button", { name: "Back to latest messages" }).click();
  await located.waitFor({ state: "hidden" });
  await page.getByText("Follow-up chat 61", { exact: true }).waitFor();

  const serviceBot = await serviceClient.createBot("Briefing service", "Generate reports.");
  await serviceClient.setBotTool(serviceBot.id, "ask_user", true);
  await serviceClient.setBotTool(serviceBot.id, "save_text_artifact", true);
  const serviceConversation = await serviceClient.createConversation(serviceBot.id);
  const privateRun = await serviceClient.sendMessage(serviceConversation.id, "Generate a briefing", "service-briefing");
  const approvalDeadline = AbortSignal.timeout(10_000);
  while (!(await userClient.listActions(privateRun.id)).length) await sleep(40, undefined, { signal: approvalDeadline });
  const inboxBadge = page.getByRole("button", { name: /Needs attention\s*1/ });
  await inboxBadge.waitFor();
  await inboxBadge.click();
  await page.getByRole("dialog", { name: "Needs attention" }).getByRole("button", { name: "Open task" }).click();
  const serviceTask = page.getByRole("dialog", { name: "Briefing service" });
  await serviceTask.getByRole("button", { name: "Markdown", exact: true }).click();
  await serviceTask.getByRole("button", { name: "Allow once" }).click();
  await serviceTask.getByText("The briefing was delivered.", { exact: true }).waitFor();
  await serviceTask.getByRole("link", { name: "Team briefing.md" }).waitFor();
  await serviceTask.getByRole("button", { name: "Close" }).click();
  await inboxBadge.waitFor({ state: "hidden" });

  await serviceClient.setBotTool(serviceBot.id, "computer_request_takeover", true);
  const delegatedDesktopRun = await serviceClient.createRun(serviceBot.id, "Open the computer", "service-desktop");
  await inboxBadge.click();
  await page.getByRole("dialog", { name: "Needs attention" }).getByRole("button", { name: "Open task" }).click();
  await serviceTask.getByRole("button", { name: "Open computer and take over" }).click();
  const delegatedDesktop = page.getByRole("dialog", { name: "Briefing service's computer" });
  await delegatedDesktop.getByText("Take over to see the desktop.", { exact: true }).waitFor();
  await delegatedDesktop.getByRole("button", { name: "Take over", exact: true }).click();
  await delegatedDesktop.getByRole("img", { name: "Bot computer screen" }).waitFor();
  const withoutLease = await page.request.get(`${website}/api/bots/${serviceBot.id}/computer/frame?runId=${delegatedDesktopRun.id}`);
  assert.equal(withoutLease.status(), 409);
  assert.equal((await withoutLease.json()).error, "computer_lease_required");
  captureUnavailable = true;
  try {
    await delegatedDesktop.getByText("The desktop view is currently unavailable.", { exact: true }).waitFor();
    await delegatedDesktop.getByRole("button", { name: "Return computer", exact: true }).click();
    assert.equal((await serviceClient.waitForRun(delegatedDesktopRun.id, undefined, AbortSignal.timeout(10_000))).state, "succeeded");
  } finally { captureUnavailable = false; }
  await delegatedDesktop.waitFor({ state: "hidden" });
  await serviceTask.getByRole("button", { name: "Close" }).click();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Open navigation" }).waitFor();
  await page.getByRole("button", { name: /Members/ }).click();
  await page.getByText("Person · Group owner", { exact: true }).waitFor();
  await page.screenshot({ path: join(output, "mobile-members.png") });
  await page.getByRole("button", { name: "Close" }).click();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await page.screenshot({ path: join(output, "mobile-chat.png") });

  await page.setViewportSize({ width: 1320, height: 900 });
  await page.getByRole("button", { name: "Automations" }).click();
  const scheduleRow = automations.locator("li").filter({ hasText: "Weekday handoff" });
  const runSchedule = scheduleRow.getByRole("button", { name: "Run now" });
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
  await notices.getByText("Connection lost. Retry when back online.", { exact: true }).waitFor();
  assert(firstReceipt?.runId);
  assert.deepEqual((await scheduleHistory()).map(({ id }) => id), [firstReceipt.id]);

  await page.reload();
  await page.getByRole("button", { name: "Automations" }).click();
  await page.route(`**/api/schedules/${schedule.id}/history`, (route) =>
    route.fulfill({ status: 502, json: { error: "hyperbot_unavailable" } }), { times: 1 });
  await runSchedule.click();
  const openTask = scheduleRow.getByRole("button", { name: "Open task" });
  await openTask.waitFor();
  assert.equal(await openTask.getAttribute("data-id"), firstReceipt.runId);
  await notices.getByText("Run submitted. Run history is temporarily unavailable.", { exact: true }).waitFor();
  await scheduleRow.getByRole("button", { name: "Run history" }).click();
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
  await automations.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "Automations" }).click();
  await scheduleRow.getByText(/^Latest result · Reply pending delivery ·/).waitFor();
  await scheduleRow.getByRole("button", { name: "Run history" }).click();
  const pendingRow = scheduleRow.locator("[data-history-rows] > p").first();
  await pendingRow.getByText(/Reply pending delivery/).waitFor();
  assert.equal(await pendingRow.getByRole("button", { name: "Retry task", exact: true }).count(), 0);
  await pendingRow.getByRole("button", { name: "Open task" }).click();
  const scheduledChild = page.locator(`[data-run-id="${scheduled.childRunId}"]`);
  await scheduledChild.getByRole("button", { name: "Retry delivery", exact: true }).click();
  await page.locator("[data-message-id] > .message-text").filter({ hasText: /^The weekday briefing was delivered.$/ }).waitFor();
  assert.equal((await scheduleHistory())[0].replyDeliveryStatus, "published");
  await page.getByRole("button", { name: "Automations" }).click();
  await scheduleRow.getByText(/^Latest result · Done ·/).waitFor();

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
    await Promise.all(chats.map((tab) => tab.getByRole("textbox", { name: "Message", exact: true }).fill("Local draft")));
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
    const newChat = tab.getByRole("button", { name: "New conversation", exact: true });
    await newChat.click();
    await tab.getByText("Connection lost. Retry when back online.", { exact: true }).waitFor();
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

test("Chat shows private specialist progress across reload and one final answer", { timeout: 36_000 }, async t => {
  const { nativeProduct, modelTurn, answer } = await import("./advanced-product-native-fixture.mjs");
  const release = Promise.withResolvers();
  const { client, address, token } = await nativeProduct(t, async body => {
    const { context, call, results } = modelTurn(body);
    if (context.current_request.includes("private research")) {
      await release.promise;
      return answer("Private finding");
    }
    if (!results.length) return call("research", "spawn_agent", { name: "atlas", task: "Check sources." });
    if (results.length === 1) return call("wait", "wait_agent", { name: "atlas" });
    return answer("The report is ready.");
  });
  const bot = await client.createBot("Analyst", "Research using specialists.");
  await client.createConversation(bot.id);
  const chat = createChatApp({ baseUrl: address, credential: token, accessKey });
  t.after(() => chat.close());
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(9_000);
  try {
    await page.goto(await chat.listen({ host: "127.0.0.1", port: 0 }));
    await page.getByLabel("Access key").fill(accessKey);
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("button", { name: "Analyst", exact: true }).click();
    await message(page, "Research this report");
    await page.getByText("Waiting for specialist").waitFor();
    await page.reload();
    await page.getByText(/atlas \(research\)/).waitFor();
    assert(await page.getByRole("button", { name: "Add instruction" }).isVisible());
  } finally { release.resolve(); }
  await page.getByText("The report is ready.", { exact: true }).waitFor();
  assert.equal(await page.getByText("Private finding").count(), 0);
});

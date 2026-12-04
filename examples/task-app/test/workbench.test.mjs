import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { modelReply, startModelStream } from "../../../tests/support/openai.mjs";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { createChatApp } from "../../../apps/chat/dist/server.js";
import { createDesktopTestApi } from "../../../tests/support/computer-lifecycle.mjs";
import { ComputerManager } from "../../../packages/execution/dist/computers.js";
import { Store } from "../../../packages/persistence/dist/store.js";
import { WorkerRuntime } from "../../../packages/agent-core/dist/index.js";
import { KeywordMemories, RecentTurns } from "../../../packages/core/dist/index.js";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { start } from "../../../tests/support/process.mjs";
import { createTaskApp } from "../dist/server.js";

const ownerKey = "workbench-browser-owner-token";
const workerKey = "workbench-browser-worker-token";
const output = "test-results/task";
const checklistMarkdown = "# Handoff checklist\nDelivery confirmed.\n<strong>Description</strong>\n";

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
    if (messages.some(({ content }) => typeof content === "string" && content.includes('"decision":"ignore|respond|intervene"'))) {
      modelReply(response, body, { role: "assistant", content: '{"decision":"respond","effort":"quick","reason":"fixture"}' },
        { id: `judge-${++requests}`, model: "workbench-model" });
      return;
    }
    const user = messages.findLast(({ role }) => role === "user")?.content;
    const context = typeof user === "string" && user.startsWith("{") ? JSON.parse(user) : { current_request: user };
    const input = context.current_request;
    const previous = new Set(messages.flatMap(({ tool_calls = [] }) => tool_calls).map(({ id }) => id));
    let message = { role: "assistant", content: "The standalone task is complete." };
    if (input === "Generate a handoff checklist") {
      if (!previous.has("choose")) message = tool("choose", "ask_user", { question: "What format should the checklist use?", options: ["Markdown", "Plain text"] });
      else if (!previous.has("write")) message = tool("write", "save_text_artifact", {
        name: "Handoff checklist.md", text: checklistMarkdown, format: "markdown",
      });
      else if (body.stream) {
        const stream = startModelStream(response, { id: `chatcmpl-workbench-${++requests}`, model: "workbench-model" });
        stream.write({ content: "Handoff checklist" });
        await releaseReply.promise;
        stream.write({ content: " was delivered." });
        stream.finish();
        return;
      } else message = { role: "assistant", content: "Handoff checklist was delivered." };
    } else if (input === "Read the handoff checklist from private chat" || input === "Start a standalone task with the handoff checklist") {
      const file = context.input_artifacts?.[0];
      const hasReader = body.tools?.some(({ function: definition }) => definition.name === "read_artifact");
      const result = messages.find(({ tool_call_id }) => tool_call_id === "read-notes");
      if (!result && file && hasReader) message = tool("read-notes", "read_artifact", { artifact_id: file.id });
      else if (String(result?.content).includes("Delivery confirmed")) message = { role: "assistant", content: "The original handoff checklist was read." };
      else message = { role: "assistant", content: "Could not read the attachment." };
    } else if (input === "Take over from the workbench" || previous.has("workbench-takeover")) {
      const returned = messages.find(({ role, tool_call_id }) => role === "tool" && tool_call_id === "workbench-takeover");
      if (returned) returnedDesktopFrame = JSON.stringify(messages).includes("data:image/png;base64,");
      message = returned ? { role: "assistant", content: "Computer returned. The original task is complete." }
        : tool("workbench-takeover", "computer_request_takeover", { reason: "Enter the test text in the original window." });
    } else if (input === "Keep in the inbox") {
      message = tool("park", "ask_user", { question: "Human approval is needed to continue." });
    } else if (input === "Retry an automation task") {
      if (failAutomation) {
        failAutomation = false;
        response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
          error: { type: "invalid_request_error", message: "fixture fails this attempt" },
        }));
        return;
      }
      message = { role: "assistant", content: "Automation retried successfully." };
    } else if (input === "Hand off the briefing") {
      const saved = messages.find(({ tool_call_id }) => tool_call_id === "stage-file");
      if (!saved) message = tool("stage-file", "save_text_artifact", {
        name: "Intermediate material.md", text: "# Intermediate material\n", format: "markdown",
      });
      else message = tool("pass-stage", "delegate", {
        bot_id: handoffTarget,
        instruction: "Finish the briefing using the intermediate material", summary: "Continue working with the intermediate material.",
        artifact_ids: [String(saved.content).match(/Artifact ID: ([a-f0-9-]{36})/)?.[1]],
      });
    } else if (input === "Finish the briefing using the intermediate material") {
      if (handoffFailures > 0) {
        handoffFailures--;
        if (handoffFailures === 0) await releaseHandoffFailure.promise;
        response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
          error: { type: "invalid_request_error", message: "fixture fails the handoff attempt" },
        }));
        return;
      }
      message = { role: "assistant", content: "The handoff task is complete." };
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
  await page.getByRole("button", { name: "+ New task", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New task" });
  await dialog.getByLabel("Task description").fill(input);
  if (attach) await dialog.getByLabel("Linked conversation").selectOption({ label: "Conversation 1" });
  await dialog.getByRole("button", { name: "Submit task" }).click();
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
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerKey, HYPERBOT_WORKER_PORT: "0",
    HYPERBOT_MODEL: "workbench-model", HYPERBOT_MODEL_URL: model.base, HYPERBOT_MODEL_KEY: "local-fixture", HYPERBOT_MODEL_ACCEPTS_IMAGES: "1",
  }, "Hyperbot worker listening at ");
  const store = new Store(":memory:", undefined, {
    id: "workbench-publisher", version: "1",
    publish(publication, commit) {
      const failures = publication.kind === "message" && publication.text === "The handoff task is complete." ? 2 : 1;
      if (publication.delivery.attempts < failures) throw new Error("Local delivery unavailable");
      return commit();
    },
  });
  const server = await createDesktopTestApi({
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
  const seed = await anotherApp.createRun(bot.id, "Task from before opening the workbench", randomUUID());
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
  await page.getByLabel("Access key").fill(taskKey);
  await page.getByRole("button", { name: "Open workbench" }).click();
  await page.getByRole("heading", { name: "Tasks", exact: true }).waitFor();
  assert(!String(await page.content()).includes(taskCredential));
  let external;
  try {
    const feedUrl = new URL((await openingFeed).url());
    assert.equal(feedUrl.searchParams.get("cursor"), String(snapshot.eventCursor));
    external = await anotherApp.createRun(bot.id, "Cross-app task from before the workbench subscribed", randomUUID());
    await anotherApp.waitForRun(external.id, undefined, AbortSignal.timeout(8_000));
    assert.equal(await page.locator(`#task-list [data-id="${external.id}"]`).count(), 0);
  } finally {
    releaseListFeed.resolve();
  }
  await page.locator(`#task-list [data-id="${external.id}"] [data-state="succeeded"]`).waitFor();

  await submitTask(page, "Generate a handoff checklist", true);
  await page.getByText("What format should the checklist use?").waitFor();
  const [attached] = await sdk.listRuns(conversation.id);
  assert.equal(attached.conversationId, conversation.id);
  assert(page.url().endsWith(`#run/${attached.id}`));

  await page.getByLabel("Task status").selectOption("succeeded");
  await page.locator("#task-list").getByRole("button", { name: /Task from before opening the workbench/ }).click();
  await page.waitForURL(`**/#run/${seed.id}`);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Needs attention", exact: true }).click();
  const inbox = page.getByRole("dialog", { name: "Needs attention" });
  await inbox.getByText("What format should the checklist use?").waitFor();
  assert.equal(await page.locator(`#task-list [data-id="${attached.id}"]`).count(), 0);

  await chatPage.goto(`${chatUrl}/#bot/${bot.id}/${conversation.id}`);
  await chatPage.getByLabel("Access key").fill(chatKey);
  await chatPage.getByRole("button", { name: "Continue" }).click();
  await chatPage.getByRole("button", { name: "Markdown", exact: true }).click();
  await inbox.getByRole("heading", { name: "Approval required · Field Notes" }).waitFor();
  assert.equal(await inbox.getByText("What format should the checklist use?").count(), 0);
  await page.screenshot({ path: join(output, "mobile-inbox.png") });
  await inbox.getByRole("button", { name: "Open task · Field Notes · Approval required" }).click();
  await page.waitForURL(`**/#run/${attached.id}`);
  await page.getByRole("region", { name: "Approval required" }).and(page.locator(":focus")).waitFor();
  await page.setViewportSize({ width: 1310, height: 900 });
  await page.getByLabel("Task status").selectOption("");
  const listPath = "**/api/runs?*";
  const unavailableList = (route) => route.fulfill({ status: 503, json: { error: "hyperbot_unavailable" } });
  await page.route(listPath, unavailableList);
  await page.reload();
  await page.getByRole("button", { name: "Allow once" }).waitFor();
  await page.getByText("Could not load tasks.", { exact: true }).waitFor();
  await page.unroute(listPath, unavailableList);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.locator("#task-list").getByRole("button", { name: /Generate a handoff checklist/ }).waitFor();
  assert(page.url().endsWith(`#run/${attached.id}`));

  const snapshotPath = `**/api/runs/${attached.id}/summary`;
  const unavailableDetail = (route) => route.fulfill({ status: 502, json: { error: "hyperbot_unavailable" } });
  await page.route(snapshotPath, unavailableDetail);
  await page.reload();
  await page.getByRole("heading", { name: "Could not open task" }).waitFor();
  await page.unroute(snapshotPath, unavailableDetail);
  const navigationLength = await page.evaluate(() => history.length);
  await page.getByRole("button", { name: "Reload task details", exact: true }).click();
  await page.getByRole("button", { name: "Allow once" }).waitFor();
  assert(page.url().endsWith(`#run/${attached.id}`));
  assert.equal(await page.evaluate(() => history.length), navigationLength);
  assert.equal(await page.locator("#detail-heading").evaluate((heading) => document.activeElement === heading), true);
  // A refresh from the outgoing document can also request the selected task during navigation.
  const disconnectDetail = (route) => route.abort();
  await page.route(snapshotPath, disconnectDetail);
  await page.reload();
  await page.getByRole("heading", { name: "Could not open task" }).waitFor();
  await page.unroute(snapshotPath, disconnectDetail);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByRole("button", { name: "Allow once" }).waitFor();
  assert(page.url().endsWith(`#run/${attached.id}`));
  await page.screenshot({ path: join(output, "desktop-approval.png") });
  await page.getByRole("button", { name: "Allow once" }).click();
  const failedSnapshot = Promise.withResolvers();
  try {
    await Promise.all([page, chatPage].map((tab) => tab.locator("[data-stream-output]").filter({ hasText: /^Handoff checklist$/ }).waitFor()));
    await page.route(snapshotPath, async (route) => {
      await route.abort();
      failedSnapshot.resolve();
    });
  } finally {
    model.releaseReply();
  }
  await page.locator("#timeline").getByText("Done", { exact: true }).waitFor();
  await failedSnapshot.promise;
  assert.equal(await page.locator('#detail-heading [data-state="succeeded"]').count(), 0);
  await context.setOffline(true);
  await page.getByText("Disconnected", { exact: true }).waitFor();
  await page.unroute(snapshotPath);
  await page.route(`**/api/runs/${attached.id}/events?*`, (route) =>
    route.fulfill({ status: 503, contentType: "text/plain", body: "temporarily unavailable" }), { times: 1 });
  await context.setOffline(false);
  await page.getByText("Handoff checklist was delivered.", { exact: true }).waitFor();
  await page.getByText("Complete", { exact: true }).waitFor();
  await chatPage.getByText("Handoff checklist was delivered.", { exact: true }).waitFor();
  assert.equal(await page.locator("#timeline").getByText("User input requested", { exact: true }).count(), 2);

  const download = page.waitForEvent("download");
  await page.getByRole("link", { name: /Handoff checklist\.md/ }).click();
  const file = await download;
  assert.equal(file.suggestedFilename(), "Handoff checklist.md");
  assert.equal(await readFile(await file.path(), "utf8"), checklistMarkdown);
  await page.getByRole("button", { name: "Preview Handoff checklist.md", exact: true }).click();
  const preview = page.getByRole("dialog", { name: "Handoff checklist.md", exact: true });
  await preview.getByRole("link", { name: "Download file" }).waitFor();
  assert.equal(await preview.locator("pre").textContent(), checklistMarkdown);
  assert.equal(await preview.locator("pre strong").count(), 0);
  await preview.getByRole("button", { name: "Close" }).click();
  const [notes] = await sdk.listArtifacts(attached.id);
  const quoteFile = chatPage.getByRole("button", { name: "Reference Handoff checklist.md", exact: true });
  await quoteFile.click();
  await chatPage.getByRole("button", { name: "Remove reference Handoff checklist.md", exact: true }).click();
  await quoteFile.click();
  await chatPage.getByRole("textbox", { name: "Message" }).fill("Read the handoff checklist from private chat");
  await chatPage.getByRole("button", { name: /^Send/ }).click();
  await chatPage.getByText("The original handoff checklist was read.", { exact: true }).waitFor();
  const privateReuse = (await sdk.listRuns(conversation.id)).find(({ input }) => input === "Read the handoff checklist from private chat");
  assert.deepEqual((await sdk.listInputArtifacts(privateReuse.id)).map(({ id }) => id), [notes.id]);

  await page.getByRole("button", { name: "Create task with Handoff checklist.md" }).click();
  const newWithFile = page.getByRole("dialog", { name: "New task" });
  await newWithFile.getByText("Input files · Handoff checklist.md").waitFor();
  await newWithFile.getByLabel("Task description").fill("Start a standalone task with the handoff checklist");
  await newWithFile.getByRole("button", { name: "Submit task" }).click();
  await page.getByText("The original handoff checklist was read.", { exact: true }).waitFor();
  await page.getByRole("heading", { name: "Input files" }).waitFor();
  const standaloneReuse = await sdk.getRun(page.url().split("#run/").at(-1));
  assert.equal(standaloneReuse.conversationId, null);
  assert.deepEqual((await sdk.listInputArtifacts(standaloneReuse.id)).map(({ id }) => id), [notes.id]);

  await submitTask(page, "Keep in the inbox");
  await page.getByText("Human approval is needed to continue.").waitFor();
  const parked = (await sdk.runs({ state: "waiting_user" })).items[0].run;
  assert.equal(parked.conversationId, null);
  await submitTask(page, "Run another task");
  await page.getByText("The standalone task is complete.", { exact: true }).waitFor();
  const retryInput = "Retry after the delivery receipt is lost";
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
    await route.fulfill({ status: 201, json: { error: "private malformed response fixture" } });
  });
  async function sendWithoutOpeningResult() {
    await page.getByRole("button", { name: "+ New task", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "New task" });
    await dialog.getByLabel("Task description").fill(retryInput);
    await dialog.getByLabel("Linked conversation").selectOption({ label: "New conversation" });
    await dialog.getByRole("button", { name: "Submit task" }).click();
  }
  await sendWithoutOpeningResult();
  await page.getByText("Connection lost. Retry when back online.", { exact: true }).waitFor();
  assert(createdConversation?.id);
  assert.equal(acceptedRun, undefined);
  assert.equal((await sdk.listConversations(bot.id)).length, conversationsBefore + 1);
  await page.reload();
  await sendWithoutOpeningResult();
  await page.getByText("Hyperbot returned an unreadable response.", { exact: false }).waitFor();
  assert.equal(await page.getByText("private malformed response fixture").count(), 0);
  assert.equal(acceptedRun?.conversationId, createdConversation.id);
  await page.reload();
  await sendWithoutOpeningResult();
  await page.getByRole("heading", { name: retryInput, exact: true }).waitFor();
  assert(page.url().endsWith(`#run/${acceptedRun.id}`));
  assert.equal((await sdk.listConversations(bot.id)).length, conversationsBefore + 1);
  await page.unroute(runPath);
  await page.unroute(conversationPath);
  await page.getByLabel("Task status").selectOption("waiting_user");
  const queue = page.locator("#task-list");
  await queue.getByRole("button", { name: /Keep in the inbox/ }).click();
  await page.route(`**/api/runs/${parked.id}/cancel`, (route) => {
    assert.deepEqual(route.request().postDataJSON(), { expectedAttempt: 0 });
    return route.continue({ postData: { expectedAttempt: 1 } });
  }, { times: 1 });
  await page.getByRole("button", { name: "Stop task" }).click();
  await page.getByText("This task has a new execution attempt. Check its current status and try again.", { exact: true }).waitFor();
  assert.equal((await sdk.getRun(parked.id)).state, "waiting_user");
  await page.getByRole("button", { name: "Stop task" }).click();
  await page.locator("#detail-heading").getByText("Cancelled", { exact: true }).waitFor();
  assert.equal((await sdk.getRun(parked.id)).state, "cancelled");
  assert.deepEqual((await sdk.listRuns(conversation.id)).map(({ id }) => id), [attached.id, privateReuse.id]);

  await page.getByLabel("Task status").selectOption("");
  const { id: computerId } = await sdk.botComputer(bot.id);
  await sdk.setBotTool(bot.id, "computer_request_takeover", true);
  const desktopRun = await sdk.createRun(bot.id, "Take over from the workbench", randomUUID());
  await page.getByRole("button", { name: "Needs attention", exact: true }).click();
  await inbox.getByRole("heading", { name: "Computer takeover needed · Field Notes" }).waitFor();
  await inbox.getByRole("button", { name: /^Open task/ }).click();
  await page.waitForURL(`**/#run/${desktopRun.id}`);
  const desktop = page.getByRole("dialog", { name: "Field Notes's computer" });
  await page.route(`**/api/bots/${bot.id}/computer/lease`, (route) => {
    assert.deepEqual(route.request().postDataJSON(), { runId: desktopRun.id, expectedAttempt: 0 });
    return route.continue({ postData: { runId: desktopRun.id, expectedAttempt: 1 } });
  }, { times: 1 });
  await page.locator("#detail-heading").getByRole("button", { name: "Computer", exact: true }).click();
  await desktop.getByRole("button", { name: "Take over" }).click();
  await desktop.getByText("This task has a new execution attempt. Check its current status and try again.", { exact: true }).waitFor();
  await desktop.getByRole("button", { name: "Close", exact: true }).click();
  const takeover = page.getByRole("region", { name: "Computer takeover needed" });
  await takeover.getByRole("button", { name: "Open computer and take over" }).click();
  await desktop.getByRole("button", { name: "Take over" }).click();
  await desktop.getByRole("img", { name: "Bot computer screen" }).waitFor();
  const input = desktop.getByRole("textbox", { name: "Send text to computer" });
  await input.fill("Workbench takeover check");
  await desktop.getByRole("button", { name: "Input", exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#desktop-paste input')?.value === "");
  assert.deepEqual(await desktopInput.promise, { id: computerId, event: { type: "text", text: "Workbench takeover check" } });
  await page.route(`**/api/bots/${bot.id}/computer/lease`, async (route) => {
    assert.equal(route.request().method(), "DELETE");
    await route.fulfill({ status: 503, json: { error: "computer_backend_unavailable" } });
  }, { times: 1 });
  await desktop.getByRole("button", { name: "Return computer" }).click();
  await desktop.getByText("The desktop service is temporarily unavailable. Check that the desktop host is running.", { exact: true }).waitFor();
  assert.equal((await sdk.getRun(desktopRun.id)).state, "waiting_user");
  await page.route(`**/api/bots/${bot.id}/computer/lease`, async (route) => {
    assert.equal(route.request().method(), "DELETE");
    const response = await route.fetch();
    assert.equal(response.status(), 204);
    await route.abort();
  }, { times: 1 });
  await desktop.getByRole("button", { name: "Return computer" }).click();
  await desktop.getByText("Connection lost. Retry when back online.", { exact: true }).waitFor();
  await sdk.waitForRun(desktopRun.id, undefined, AbortSignal.timeout(8_000));
  await desktop.getByText("Return status could not be confirmed. You can retry.", { exact: true }).waitFor();
  await desktop.getByRole("button", { name: "Return computer" }).click();
  await desktop.waitFor({ state: "hidden" });
  await page.getByText("Computer returned. The original task is complete.", { exact: true }).waitFor();
  assert(page.url().endsWith(`#run/${desktopRun.id}`));
  assert.equal((await sdk.getRun(desktopRun.id)).state, "succeeded");
  assert.equal((await sdk.botComputer(bot.id)).id, computerId);
  assert.deepEqual(await sdk.listActions(desktopRun.id), []);
  assert(model.sawReturnedDesktopFrame());
  await page.getByRole("button", { name: "Computer", exact: true }).click();
  await desktop.getByRole("button", { name: "Take over" }).click();
  await desktop.getByRole("button", { name: "Return computer" }).click();
  await desktop.getByRole("button", { name: "Take over" }).waitFor();
  await desktop.getByRole("button", { name: "Close" }).click();
  const group = await sdk.createGroup("Delivery group");
  await sdk.addGroupMember(group.id, "bot", bot.id);
  const { runs: [groupRun] } = await sdk.postGroupMessage(group.id,
    { input: "Send a group notification", mentionedBotIds: [bot.id] }, randomUUID());
  await sdk.waitForRun(groupRun.id, undefined, AbortSignal.timeout(8_000));
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await queue.getByRole("button", { name: /Send a group notification/ }).click();
  await page.getByRole("heading", { name: "Pending delivery" }).waitFor();
  assert.equal((await sdk.listGroupMessages(group.id)).length, 1);
  await page.getByRole("button", { name: "Retry delivery Group reply" }).click();
  await page.getByRole("heading", { name: "Pending delivery" }).waitFor({ state: "hidden" });
  const messages = await sdk.listGroupMessages(group.id);
  assert.deepEqual(messages.filter(({ authorKind }) => authorKind === "bot").map(({ runId }) => runId), [groupRun.id]);

  const schedule = await sdk.createSchedule({
    botId: bot.id, name: "Automation recovery", instruction: "Retry an automation task", startAtLocal: "2099-12-29T08:00",
    timeZone: "UTC", cadence: "once",
  });
  const occurrence = await sdk.runScheduleNow(schedule.id, randomUUID());
  assert.equal((await sdk.waitForRun(occurrence.runId, undefined, AbortSignal.timeout(8_000))).state, "failed");
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  const unknownRunError = "private legacy error fixture";
  await page.route(`**/api/runs/${occurrence.runId}/summary`, async (route) => {
    const response = await route.fetch();
    const summary = await response.json();
    await route.fulfill({ response, json: { ...summary, run: { ...summary.run, error: unknownRunError } } });
  }, { times: 1 });
  await queue.getByRole("button", { name: /Retry an automation task/ }).click();
  await page.getByText("Complete", { exact: true }).waitFor();
  await page.getByText("The task ended unexpectedly.", { exact: false }).waitFor();
  assert.equal(await page.getByText(unknownRunError).count(), 0);
  await page.route(`**/api/runs/${occurrence.runId}/retry-automation`, async (route) => {
    const accepted = await route.fetch();
    assert(accepted.ok());
    assert.equal((await accepted.json()).attempt, 1);
    await route.abort();
  }, { times: 1 });
  await page.getByRole("button", { name: "Retry automation" }).click();
  await page.getByText("Connection lost. Retry when back online.", { exact: true }).waitFor();
  assert.equal((await sdk.waitForRun(occurrence.runId, undefined, AbortSignal.timeout(8_000))).state, "succeeded");
  await page.getByText("Automation retried successfully.", { exact: true }).waitFor();
  await page.locator("#timeline").getByText(/The worker reported a failure/).waitFor();
  assert.equal((await sdk.getRun(occurrence.runId)).attempt, 1);

  const editor = await sdk.createBot("Editor", "Finish briefs from stage files.");
  model.setHandoffTarget(editor.id);
  await sdk.addGroupMember(group.id, "bot", editor.id);
  const { runs: [handoff] } = await sdk.postGroupMessage(group.id, {
    input: "Hand off the briefing", mentionedBotIds: [bot.id], handoffBotId: editor.id,
  }, randomUUID());
  await page.goto(`${taskUrl}/#run/${handoff.id}`);
  await page.getByRole("button", { name: "Allow once" }).click();
  const failedHandoff = await sdk.waitForRun(handoff.id, undefined, AbortSignal.timeout(12_000));
  assert.equal(failedHandoff.state, "failed", worker.diagnostics());
  assert(failedHandoff.childRunId);
  const childId = failedHandoff.childRunId;
  const [stage] = await sdk.listArtifacts(handoff.id);
  assert.equal(stage.name, "Intermediate material.md");
  assert.equal((await sdk.runSummary(childId)).canRetryHandoff, true);

  await page.getByRole("link", { name: /Intermediate material\.md/ }).waitFor();
  await page.getByRole("button", { name: "Open handoff task" }).click();
  assert(page.url().endsWith(`#run/${childId}`));
  await page.getByRole("heading", { name: "Input files" }).waitFor();
  await page.getByRole("button", { name: "Preview Intermediate material.md" }).click();
  const stagePreview = page.getByRole("dialog", { name: "Intermediate material.md" });
  await stagePreview.getByRole("link", { name: "Download file" }).waitFor();
  assert.equal(await stagePreview.locator("pre").textContent(), "# Intermediate material\n");
  await stagePreview.getByRole("button", { name: "Close" }).click();

  await chatPage.goto(`${chatUrl}/?view=group#group/${group.id}`);
  const childCard = chatPage.locator(`[data-run-id="${childId}"]`);
  await childCard.getByRole("button", { name: "Retry handoff" }).waitFor();
  await sdk.removeGroupMember(group.id, "bot", editor.id);
  assert.equal((await sdk.runSummary(childId)).canRetryHandoff, false);
  await chatPage.reload();
  await childCard.getByText("Execution failed", { exact: true }).waitFor();
  await page.reload();
  await page.locator("#detail-heading").getByText("Execution failed", { exact: true }).waitFor();
  assert.equal(await childCard.getByRole("button", { name: "Retry handoff" }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Retry handoff" }).count(), 0);
  assert.equal(await page.getByRole("heading", { name: "Input files" }).count(), 0);
  await page.getByRole("button", { name: "Open parent task" }).click();
  await page.getByRole("link", { name: /Intermediate material\.md/ }).waitFor();

  await sdk.addGroupMember(group.id, "bot", editor.id);
  await page.getByRole("button", { name: "Open handoff task" }).click();
  await page.getByText("Complete", { exact: true }).waitFor();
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
    await childCard.getByText("Running", { exact: true }).waitFor();
    model.releaseHandoffFailure();
    await childCard.getByText("Execution failed", { exact: true }).waitFor();
  } finally {
    model.releaseHandoffFailure();
    releaseSnapshot.resolve();
  }
  const retryLatest = childCard.getByRole("button", { name: "Retry handoff" }).and(chatPage.locator("[data-attempt='1']"));
  await retryLatest.click();
  await page.getByText("The handoff task is complete.", { exact: true }).waitFor();
  assert(page.url().endsWith(`#run/${childId}`));
  assert.equal((await sdk.getRun(childId)).attempt, 2);
  assert.deepEqual((await sdk.listInputArtifacts(childId)).map(({ id }) => id), [stage.id]);
  await page.getByRole("button", { name: "Retry delivery Group reply" }).waitFor();
  const childReceiptsPath = `**/api/runs/${childId}/deliveries`;
  const unavailableReceipts = (route) => route.fulfill({ status: 503, json: { error: "hyperbot_unavailable" } });
  const handoffDelivery = page.getByRole("button", { name: "Retry delivery Group reply from the receiving bot", exact: true });
  await page.route(childReceiptsPath, unavailableReceipts);
  try {
    await page.getByRole("button", { name: "Open parent task" }).click();
    await page.waitForURL(`**/#run/${handoff.id}`);
    await page.getByRole("link", { name: /Intermediate material\.md/ }).waitFor();
    await page.getByText("Some delivery receipts could not be loaded.", { exact: true }).waitFor();
    assert.equal(await page.getByRole("heading", { name: "Could not open task" }).count(), 0);
    const refreshAttempt = page.waitForResponse((response) =>
      response.url().endsWith(`/api/runs/${childId}/deliveries`) && response.status() === 503);
    await page.getByRole("button", { name: "Refresh delivery status", exact: true }).click();
    await refreshAttempt;
  } finally { await page.unroute(childReceiptsPath, unavailableReceipts); }
  // The event feed may refresh the receipt as soon as the route is available.
  const readyToRefresh = page.locator('button[data-cmd="refresh-delivery"]:enabled');
  await readyToRefresh.or(handoffDelivery).first().evaluate((button) => {
    if (button.dataset.cmd === "refresh-delivery") button.click();
  });
  await page.locator("#event-status").getByText("Awaiting delivery", { exact: true }).waitFor();
  await handoffDelivery.waitFor();
  const pendingEvents = page.locator("#timeline").getByText("Group delivery needs retry", { exact: true });
  await pendingEvents.first().waitFor();
  assert.equal(await pendingEvents.count(), 1);
  await childCard.getByRole("button", { name: "Retry delivery", exact: true }).click();
  await pendingEvents.nth(1).waitFor();
  await handoffDelivery.click();
  await page.getByRole("heading", { name: "Pending delivery" }).waitFor({ state: "hidden" });
  await page.locator("#timeline").getByText("Group delivery complete", { exact: true }).waitFor();
  await page.getByText("Complete", { exact: true }).waitFor();
  await chatPage.getByText("The handoff task is complete.", { exact: true }).waitFor();
  assert.deepEqual((await sdk.listResultDeliveries(childId)).map(({ attempts, status }) => [attempts, status]), [[3, "published"]]);
  assert.equal((await sdk.getRun(childId)).attempt, 2);
  await page.reload();
  await page.locator("#timeline").getByText("Group delivery complete", { exact: true }).waitFor();
  assert.equal(await handoffDelivery.count(), 0);
  assert.deepEqual((await sdk.listGroupMessages(group.id)).filter(({ runId }) => runId === childId)
    .map(({ authorId }) => authorId), [editor.id]);

  await queue.getByRole("button", { name: /Generate a handoff checklist/ }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await page.screenshot({ path: join(output, "mobile-result.png"), fullPage: true });
  assert.deepEqual(errors, [], worker.diagnostics());
});

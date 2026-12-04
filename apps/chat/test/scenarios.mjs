import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

export const scenarios = [];
function scenario(id, title, run, options = {}) { scenarios.push({ id, title, run, ...options }); }
const button = (scope, name) => scope.getByRole("button", { name, exact: typeof name === "string" });
const text = (scope, value) => scope.getByText(value, { exact: typeof value === "string" });
const dialog = (page, name) => page.getByRole("dialog", { name });
const tab = (panel, name) => panel.getByRole("tab", { name, exact: true });
const heading = (page, name) => page.getByRole("heading", { name, exact: true, level: 1 });
const message = (page) => page.getByRole("textbox", { name: "Message" });
const sendButton = (page) => button(page, /^Send/);
const signIn = { signedOut: true };
const narrow = { viewport: { width: 390, height: 844 } };
const group = { group: true };
const members = { ...group, members: true };
const linked = { connector: true, linked: true };
const png = { name: "chart.png", mimeType: "image/png", buffer: Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKz0AAAAASUVORK5CYII=", "base64") };
const file = (name, content) => ({ name, mimeType: "text/plain", buffer: Buffer.from(content) });

async function select(page, name) {
  await button(page, name).click();
  await heading(page, name).waitFor();
  await page.locator("#message-text:enabled").waitFor();
}
async function send(page, value) {
  if (value !== undefined) await message(page).fill(value);
  await sendButton(page).click();
}
async function attach(page, files) {
  const chooser = page.waitForEvent("filechooser");
  await button(page, "Attach files").click();
  await (await chooser).setFiles(files);
}
async function sheet(page, entry, title = entry) {
  await button(page, entry).click();
  const opened = dialog(page, title);
  await opened.waitFor();
  return opened;
}
async function setting(page) {
  await heading(page, "Atlas").waitFor();
  return sheet(page, "Settings", "Atlas settings");
}
async function expectValue(locator, expected) {
  await locator.waitFor();
  assert.equal(await locator.inputValue(), expected);
}
async function submitLogin(page, key) {
  await page.getByLabel("Access key").fill(key);
  await button(page, "Continue").click();
}
async function addMemory(sdk, atlas, value = "Keep summaries concise.") {
  return sdk.addMemory(atlas.id, value, { visibility: "private", pinned: false, tags: [] });
}
async function savedTurn(sdk, atlas, prompt) {
  const conversation = await sdk.createConversation(atlas.id);
  const run = await sdk.sendMessage(conversation.id, prompt, randomUUID());
  await sdk.waitForRun(run.id, undefined, AbortSignal.timeout(4500));
  return conversation;
}

scenario("01-valid-sign-in", "Correct access key opens Chat", async (page, { accessKey }) => {
  await submitLogin(page, accessKey);
  await heading(page, "Atlas").waitFor();
}, signIn);
scenario("02-invalid-sign-in", "Incorrect access key shows an error and leaves sign-in usable", async (page, { accessKey }) => {
  await submitLogin(page, "wrong-key");
  await page.locator("#notice").getByText(/access key/i).waitFor();
  await submitLogin(page, accessKey);
  await heading(page, "Atlas").waitFor();
}, signIn);
scenario("03-empty-sign-in", "Blank key is blocked by required-field validation", async (page) => {
  await button(page, "Continue").click();
  assert.equal(await page.getByLabel("Access key").evaluate((element) => element.validity.valueMissing), true);
}, signIn);
scenario("04-sign-out", "Sign out clears the session even after reload", async (page) => {
  await button(page, "Sign out").click();
  await heading(page, "Sign in to chat").waitFor();
  await page.reload();
  await heading(page, "Sign in to chat").waitFor();
});
scenario("05-session-reload", "A signed-in browser can reload the app", async (page) => {
  await heading(page, "Atlas").waitFor();
  await page.reload();
  await heading(page, "Atlas").waitFor();
});
scenario("06-empty-workspace", "An empty workspace offers Bot creation", async (page) => {
  await page.getByRole("heading", { name: "Start a conversation" }).waitFor();
  await page.getByRole("main").getByRole("button", { name: "New Bot" }).click();
  await dialog(page, "New Bot").waitFor();
}, { empty: true });
scenario("07-create-bot", "Create a Bot and open its conversation", async (page, { sdk }) => {
  const editor = await sheet(page, "New Bot");
  await editor.getByLabel("Name").fill("Research assistant");
  await editor.getByLabel("Bot instructions").fill("Check cited sources.");
  await button(editor, "Create and chat").click();
  await heading(page, "Research assistant").waitFor();
  assert((await sdk.listBots()).some(({ name }) => name === "Research assistant"));
});
scenario("08-cancel-create", "Dismiss Bot creation without saving", async (page, { sdk }) => {
  const editor = await sheet(page, "New Bot");
  await editor.getByLabel("Name").fill("Unsaved");
  await button(editor, "Close").click();
  await editor.waitFor({ state: "hidden" });
  assert.equal((await sdk.listBots()).length, 2);
});
scenario("09-mobile-navigation", "Mobile navigation can select a Bot and close the drawer", async (page) => {
  await button(page, "Open navigation").click();
  await select(page, "Quill");
  assert.equal(await button(page, "Close navigation").isVisible(), false);
}, narrow);
scenario("10-mobile-settings-overflow", "Bot settings stays inside a narrow viewport", async (page) => {
  const box = await setting(page);
  const bounds = await box.boundingBox();
  assert(bounds.x >= 0 && bounds.x + bounds.width <= 390);
  assert.equal(await box.locator(".sheet-body").evaluate((node) => node.scrollWidth <= node.clientWidth + 1), true);
}, { ...narrow, screenshot: true });

scenario("11-post-message", "Send a prompt and see the completed Bot reply", async (page) => {
  await send(page, "Summarize the plan.");
  await text(page, "Completed: Summarize the plan.").waitFor();
  await expectValue(message(page), "");
});
scenario("12-enter-send", "Enter submits the composer", async (page) => {
  await message(page).fill("Entered from keyboard");
  await message(page).press("Enter");
  await text(page, "Completed: Entered from keyboard").waitFor();
});
scenario("13-shift-enter", "Shift+Enter inserts a line break without dispatching", async (page) => {
  const field = message(page);
  await field.fill("First line");
  await field.press("End");
  await field.press("Shift+Enter");
  await expectValue(field, "First line\n");
  assert.equal(await page.locator("#chat-log article").count(), 0);
});
scenario("14-whitespace-draft", "Whitespace does not enable Send", async (page) => {
  await message(page).fill("  \n  ");
  assert.equal(await sendButton(page).isEnabled(), false);
});
scenario("15-switch-bot-draft", "Switching Bots preserves each private draft", async (page) => {
  await message(page).fill("Atlas-only draft");
  await select(page, "Quill");
  await expectValue(message(page), "");
  await message(page).fill("Quill-only draft");
  await select(page, "Atlas");
  await expectValue(message(page), "Atlas-only draft");
});
scenario("16-reload-history", "The conversation and reply survive reload", async (page) => {
  await send(page, "Persist this turn");
  await text(page, "Completed: Persist this turn").waitFor();
  await page.reload();
  await text(page, "Completed: Persist this turn").waitFor();
});
scenario("17-new-conversation", "A new conversation starts without the prior timeline", async (page) => {
  await send(page, "Earlier conversation");
  await text(page, "Completed: Earlier conversation").waitFor();
  const hash = new URL(page.url()).hash;
  const transition = Promise.withResolvers();
  const unblock = Promise.withResolvers();
  await page.route(/\/api\/bots\/[^/]+\/conversations$/, async (route) => {
    if (route.request().method() === "POST") {
      transition.resolve();
      await unblock.promise;
    }
    await route.continue();
  });
  await button(page, "New conversation").click();
  try {
    await transition.promise;
    assert(await message(page).isDisabled());
    assert(await button(page, "Attach files").isDisabled());
    assert(await sendButton(page).isDisabled());
  } finally {
    unblock.resolve();
  }
  await text(page, "Send a message to start the conversation.").waitFor();
  assert(await message(page).isEnabled());
  assert.notEqual(new URL(page.url()).hash, hash);
});
scenario("18-conversation-picker", "The history picker can return to a previous conversation", async (page, { sdk, atlas }) => {
  const first = await savedTurn(sdk, atlas, "Review the agenda");
  await savedTurn(sdk, atlas, "Prepare the release");
  await page.reload();
  await page.getByLabel("Private chat history").selectOption(first.id);
  await text(page, "Completed: Review the agenda").waitFor();
});
scenario("19-quote-message", "A quoted message survives submission and is navigable", async (page) => {
  await send(page, "Quote this original");
  await text(page, "Completed: Quote this original").waitFor();
  await button(page.locator(".line.own [data-message-id]").filter({ has: text(page, "Quote this original") }).first(), "Quote message").click();
  await send(page, "Follow-up on quote");
  await button(page, "Go to quoted message").click();
  await text(page, "Completed: Follow-up on quote").waitFor();
});
scenario("20-remove-quote", "Removing a quote leaves the draft text intact", async (page) => {
  await send(page, "Original message");
  await text(page, "Completed: Original message").waitFor();
  await button(page.locator(".line.own [data-message-id]").filter({ has: text(page, "Original message") }).first(), "Quote message").click();
  await message(page).fill("Keep this draft");
  await button(page, "Remove quote").click();
  await expectValue(message(page), "Keep this draft");
});
scenario("21-escape-message", "Markup in a message is rendered as text", async (page) => {
  const value = '<img src=x onerror="window.fixtureExecuted=true">';
  await send(page, value);
  await text(page, `Completed: ${value}`).waitFor();
  assert.equal(await page.evaluate(() => window.fixtureExecuted), undefined);
});

scenario("22-file-only", "A file can be sent without an extra prompt", async (page) => {
  await attach(page, [file("notes.txt", "A note")]);
  await button(page, "Remove reference notes.txt").waitFor();
  await send(page);
  await button(page, "Preview notes.txt").waitFor();
});
scenario("23-image-preview", "An attached PNG is displayed and decodes", async (page) => {
  await attach(page, [png]);
  await button(page, "Remove reference chart.png").waitFor();
  await send(page, "Describe the attachment");
  const image = page.getByRole("img", { name: "chart.png" });
  await image.waitFor();
  assert.equal(await image.evaluate(async (node) => { await node.decode(); return node.naturalWidth; }), 1);
});
scenario("24-preview-text", "A text attachment can be previewed in a dialog", async (page) => {
  await attach(page, [file("brief.txt", "Read this exact brief.")]);
  await button(page, "Remove reference brief.txt").waitFor();
  await send(page);
  await button(page, "Preview brief.txt").click();
  await text(dialog(page, "brief.txt"), "Read this exact brief.").waitFor();
});
scenario("25-download-text", "Downloading an attachment preserves its bytes and filename", async (page) => {
  await attach(page, [file("export.txt", "Export bytes")]);
  await button(page, "Remove reference export.txt").waitFor();
  await send(page);
  const download = page.waitForEvent("download");
  await page.getByRole("link", { name: /export.txt/ }).click();
  const result = await download;
  assert.equal(result.suggestedFilename(), "export.txt");
  assert.equal(await readFile(await result.path(), "utf8"), "Export bytes");
});
scenario("26-remove-attachment", "Remove a selected file before dispatch", async (page) => {
  await attach(page, [file("omit.txt", "Omit this file")]);
  await button(page, "Remove reference omit.txt").click();
  await send(page, "Text only");
  await text(page, "Completed: Text only").waitFor();
  assert.equal(await page.getByRole("link", { name: /omit.txt/ }).count(), 0);
});
scenario("27-multiple-files", "Multiple files render as separate references", async (page) => {
  await attach(page, [file("alpha.txt", "Alpha"), file("beta.txt", "Beta")]);
  await button(page, "Remove reference beta.txt").waitFor();
  await send(page);
  await button(page, "Preview alpha.txt").waitFor();
  await button(page, "Preview beta.txt").waitFor();
});
scenario("28-too-many-files", "The attachment limit reports an actionable error", async (page) => {
  await attach(page, Array.from({ length: 9 }, (_, i) => file(`file-${i}.txt`, "sample")));
  await text(page.locator("#notice"), "You can attach up to 8 files.").waitFor();
  assert.equal(await sendButton(page).isEnabled(), false);
});
scenario("29-oversized-file", "An oversized attachment is rejected before upload", async (page) => {
  await attach(page, [file("oversized.txt", Buffer.alloc(8 * 1024 * 1024 + 1))]);
  await text(page.locator("#notice"), "oversized.txt exceeds 8 MB.").waitFor();
});
scenario("30-escape-preview", "Escape closes the preview without closing the conversation", async (page) => {
  await attach(page, [file("escape.txt", "Close with Escape")]);
  await button(page, "Remove reference escape.txt").waitFor();
  await send(page);
  await button(page, "Preview escape.txt").click();
  const preview = dialog(page, "escape.txt");
  await preview.waitFor();
  await page.keyboard.press("Escape");
  await preview.waitFor({ state: "hidden" });
  await heading(page, "Atlas").waitFor();
});

scenario("31-answer-choice", "Answer a multiple-choice card and resume the run", async (page) => {
  await send(page, "Ask a choice");
  await button(page.getByRole("region", { name: "Your answer is needed" }), "Markdown").click();
  await text(page, /Tool result: .*Markdown/).waitFor();
});
scenario("32-answer-text", "Submit a free-text answer in the conversation", async (page) => {
  await send(page, "Ask a question");
  await page.getByRole("textbox", { name: "Answer" }).fill("Quarterly report");
  await button(page, "Submit answer").click();
  await text(page, /Tool result: .*Quarterly report/).waitFor();
});
scenario("33-action-inbox", "Needs attention opens the waiting task", async (page) => {
  await send(page, "Ask a choice");
  await page.getByRole("region", { name: "Your answer is needed" }).waitFor();
  await button(page, /^Needs attention/).click();
  const inbox = dialog(page, "Needs attention");
  await button(inbox, "Open task").click();
  await inbox.waitFor({ state: "hidden" });
  await button(page.getByRole("region", { name: "Your answer is needed" }), "Text").click();
  await text(page, /Tool result: .*Text/).waitFor();
});
scenario("34-approve-file", "A generated report appears after approval", async (page) => {
  await send(page, "Deliver a report");
  await button(page.getByRole("region", { name: "Approval required" }), "Allow once").click();
  await button(page, "Preview report.md").click();
  await text(dialog(page, "report.md"), /Verified/).waitFor();
});
scenario("35-deny-file", "Denying file creation resumes without the artifact", async (page) => {
  await send(page, "Deliver a report");
  await button(page.getByRole("region", { name: "Approval required" }), "Deny").click();
  await text(page, /Tool result: .*declined/i).waitFor();
  assert.equal(await button(page, "Preview report.md").count(), 0);
});
scenario("36-pending-after-reload", "An unanswered action reappears after browser reload", async (page) => {
  await send(page, "Ask a choice");
  const card = page.getByRole("region", { name: "Your answer is needed" });
  await card.waitFor();
  await page.reload();
  await button(card, "Text").click();
  await text(page, /Tool result: .*Text/).waitFor();
});
scenario("37-stop-waiting", "Stop cancels a waiting run and removes its action", async (page) => {
  await send(page, "Ask a choice");
  const card = page.getByRole("region", { name: "Your answer is needed" });
  await card.waitFor();
  await button(page, "Stop task").click();
  await card.waitFor({ state: "detached" });
});

scenario("38-edit-profile", "Renaming a Bot updates the sheet and navigation", async (page) => {
  const settings = await setting(page);
  await settings.getByLabel("Display name").fill("Atlas Editorial");
  await button(settings, "Save profile").click();
  await button(dialog(page, "Atlas Editorial settings"), "Close").click();
  await heading(page, "Atlas Editorial").waitFor();
});
scenario("39-select-model", "A model choice persists on reopening settings", async (page, { sdk, atlas }) => {
  let settings = await setting(page);
  await settings.getByLabel("Model", { exact: true }).selectOption("fixture-text");
  const change = page.waitForResponse((response) => response.request().method() === "PATCH" && response.url().endsWith(atlas.id));
  await button(settings, "Save profile").click();
  assert((await change).ok());
  assert.equal((await sdk.getBot(atlas.id)).modelId, "fixture-text");
  await button(settings, "Close").click();
  settings = await setting(page);
  await settings.getByRole("option", { name: "fixture-text" }).waitFor({ state: "attached" });
  await expectValue(settings.getByLabel("Model", { exact: true }), "fixture-text");
});
scenario("40-tool-toggle", "Disabling a Bot tool survives reopening settings", async (page) => {
  let settings = await setting(page);
  await tab(settings, "Tools").click();
  const box = () => settings.getByRole("checkbox", { name: /^Ask the user/ });
  const changed = page.waitForResponse((response) => response.request().method() === "PUT" && response.url().endsWith("/tools"));
  await box().uncheck();
  assert((await changed).ok());
  await button(settings, "Close").click();
  settings = await setting(page);
  await tab(settings, "Tools").click();
  assert.equal(await box().isChecked(), false);
});
scenario("41-create-memory", "Save a pinned private Bot memory", async (page, { sdk, atlas }) => {
  const settings = await setting(page);
  await tab(settings, "Memory").click();
  await settings.getByLabel("New memory").fill("Lead with findings.");
  await settings.getByLabel("Pin as a preference").check();
  await button(settings, "Save memory").click();
  await text(settings, "Lead with findings.").waitFor();
  assert.equal((await sdk.listMemories(atlas.id))[0].pinned, true);
});
scenario("42-edit-memory", "Edit memory and normalize comma-separated tags", async (page, { sdk, atlas }) => {
  await addMemory(sdk, atlas);
  const settings = await setting(page);
  await tab(settings, "Memory").click();
  await button(settings, "Edit").click();
  await settings.getByLabel("Edit memory").fill("Keep bullet points concise.");
  await settings.getByLabel(/Tags/).fill("Reports， Writing");
  await button(settings, "Save changes").click();
  await text(settings, "Keep bullet points concise.").waitFor();
  assert.deepEqual((await sdk.listMemories(atlas.id))[0].tags, ["Reports", "Writing"]);
});
scenario("43-memory-history", "Memory revision history can expand and collapse", async (page, { sdk, atlas }) => {
  await addMemory(sdk, atlas);
  const settings = await setting(page);
  await tab(settings, "Memory").click();
  await button(settings, "Revision history").click();
  await text(settings, "Create · Manual").waitFor();
  await button(settings, "Revision history").click();
  await text(settings, "Create · Manual").waitFor({ state: "hidden" });
});
scenario("44-delete-memory", "Delete memory and restore its empty state", async (page, { sdk, atlas }) => {
  await addMemory(sdk, atlas);
  const settings = await setting(page);
  await tab(settings, "Memory").click();
  await button(settings, "Delete").click();
  await text(settings, "No saved memories yet.").waitFor();
});
scenario("45-memory-isolation", "A different Bot's settings do not expose private memory", async (page, { sdk, atlas }) => {
  await addMemory(sdk, atlas);
  await select(page, "Quill");
  const settings = await sheet(page, "Settings", "Quill settings");
  await tab(settings, "Memory").click();
  await text(settings, "No saved memories yet.").waitFor();
});
scenario("46-memory-feature-disabled", "Settings remains usable without the memory plugin", async (page) => {
  const settings = await setting(page);
  await tab(settings, "Tools").click();
  await settings.getByRole("heading", { name: "Tools" }).waitFor();
  assert.equal(await tab(settings, "Memory").count(), 0);
}, { disable: "bot-memory" });

scenario("47-create-group", "Create a group and open its member list", async (page) => {
  const editor = await sheet(page, "New group");
  await editor.getByLabel("Name").fill("Design review");
  await button(editor, "Create group").click();
  await heading(page, "Design review").waitFor();
  await dialog(page, "Group members").waitFor();
});
scenario("48-add-member", "Add an existing Bot to a group", async (page) => {
  await select(page, "Editorial team");
  const panel = await sheet(page, /^Members/, "Group members");
  await panel.getByLabel("Add Bot").selectOption({ label: "Atlas" });
  await button(panel.locator("#add-bot"), "Add").click();
  await button(panel, "Remove Atlas").waitFor();
}, group);
scenario("49-remove-member", "Removing a Bot makes it eligible to add again", async (page) => {
  await select(page, "Editorial team");
  const panel = await sheet(page, /^Members/, "Group members");
  await button(panel, "Remove Atlas").click();
  await panel.getByRole("option", { name: "Atlas" }).waitFor({ state: "attached" });
  assert.equal(await button(panel, "Remove Atlas").count(), 0);
}, members);
scenario("50-mention-bot", "A selected group mention reaches the run dispatch", async (page, { sdk, group, atlas }) => {
  await select(page, "Editorial team");
  await message(page).press("@");
  await page.getByRole("checkbox", { name: "Atlas", exact: true }).check();
  await button(page, "Done").click();
  await send(page, "Review the draft");
  await text(page, "Completed: Review the draft").waitFor();
  const turn = (await sdk.listGroupMessages(group.id)).find(({ text }) => text === "Review the draft");
  assert(turn);
  const { runs } = await sdk.groupChat(group.id);
  assert(runs.some(({ sourceMessageId, run }) => sourceMessageId === turn.id && run.botId === atlas.id));
}, members);
scenario("51-group-files-empty", "The empty group files panel displays a useful empty state", async (page) => {
  await select(page, "Editorial team");
  const panel = await sheet(page, "Group files");
  await text(panel, /No .* files/i).waitFor();
}, group);

scenario("52-connectors-unconfigured", "Connected apps explains how to configure a missing project key", async (page) => {
  const panel = await sheet(page, "Connected apps");
  await text(panel, "HYPERBOT_COMPOSIO_API_KEY").waitFor();
});
scenario("53-filter-app", "App catalog filtering selects the matching toolkit", async (page) => {
  const panel = await sheet(page, "Connected apps");
  await panel.locator('select[name="toolkit"]:enabled').waitFor();
  await panel.getByLabel("Find an app").fill("git");
  await expectValue(panel.getByLabel("Connect an app"), "github");
}, linked);
scenario("54-filter-no-apps", "No matching apps disables link creation", async (page) => {
  const panel = await sheet(page, "Connected apps");
  await panel.getByLabel("Find an app").fill("no such connector");
  await text(panel, "No matching apps.").waitFor();
  assert.equal(await button(panel, "Get authorization link").isEnabled(), false);
}, linked);
scenario("55-composio-link", "A pending authorization updates to a verified connected account", async (page, { applyLink }) => {
  const panel = await sheet(page, "Connected apps");
  await panel.getByLabel("Connect an app").selectOption("gmail");
  await button(panel, "Get authorization link").click();
  await panel.getByRole("link", { name: "Open authorization page" }).waitFor();
  await applyLink();
  await button(panel, "Refresh after authorizing").click();
  await text(panel, "Authorization complete. Account connected.").waitFor();
}, { connector: true });
scenario("56-filter-tools", "Search within a connected account's available tools", async (page) => {
  const panel = await sheet(page, "Connected apps");
  await text(panel, "Grant Bot tool access").click();
  await panel.locator('select[name="tool"]:enabled').waitFor();
  await panel.getByLabel("Find a tool").fill("fetch emails");
  await expectValue(panel.locator('select[name="tool"]'), "GMAIL_FETCH_EMAILS");
}, linked);
scenario("57-disconnect-app", "Disconnecting the account removes its tools", async (page) => {
  const panel = await sheet(page, "Connected apps");
  await button(panel, "Disconnect account").click();
  await text(panel, "No connected accounts yet.").waitFor();
}, linked);

scenario("58-create-schedule", "Create a one-time schedule from Chat", async (page, { sdk }) => {
  const panel = await sheet(page, "Automations");
  await text(panel, "New schedule").click();
  const form = panel.locator("#new-schedule");
  await form.getByLabel("Name", { exact: true }).fill("Editorial reminder");
  await form.getByLabel("Run Bot").selectOption({ label: "Atlas" });
  await form.getByLabel("Task instructions").fill("Review the report");
  await form.getByLabel("Start time").fill("2099-10-20T09:00");
  await button(form, "Create schedule").click();
  await text(panel, "Editorial reminder").waitFor();
  assert.equal((await sdk.listSchedules()).length, 1);
}, { screenshot: true });
scenario("59-disabled-schedules", "Webhook controls remain available when schedules are disabled", async (page) => {
  const panel = await sheet(page, "Automations");
  await panel.getByRole("heading", { name: "Webhook" }).waitFor();
  assert.equal(await panel.getByRole("heading", { name: "Schedules" }).count(), 0);
}, { disable: "schedules" });
scenario("60-create-webhook", "Creating a webhook shows a one-time credential", async (page) => {
  const panel = await sheet(page, "Automations");
  await tab(panel, "Webhooks").click();
  await text(panel, "New Webhook").click();
  const form = panel.locator("#new-hook");
  await form.getByLabel("Name", { exact: true }).fill("Editorial webhook");
  await form.getByLabel("Run Bot").selectOption({ label: "Atlas" });
  await form.getByLabel("Task instructions").fill("Review the payload");
  await button(form, "Create Webhook").click();
  const issued = panel.getByLabel(/shown once/);
  await issued.waitFor();
  assert((await issued.inputValue()).length >= 16);
});

scenario("61-file-removal-send-state", "Removing the last attachment disables an empty composer", async (page) => {
  await attach(page, [file("last.txt", "One attachment")]);
  await button(page, "Remove reference last.txt").click();
  assert.equal(await sendButton(page).isEnabled(), false);
});
scenario("62-file-send-clears-chips", "Submitting an attachment clears the chip and updates Send", async (page) => {
  await attach(page, [file("once.txt", "Attach only once")]);
  await button(page, "Remove reference once.txt").waitFor();
  await send(page);
  await button(page, "Preview once.txt").waitFor();
  await button(page, "Remove reference once.txt").waitFor({ state: "detached" });
  assert.equal(await sendButton(page).isEnabled(), false);
});
scenario("63-no-tool-results", "No tools match, then clearing search restores authorization controls", async (page) => {
  const panel = await sheet(page, "Connected apps");
  await text(panel, "Grant Bot tool access").click();
  const filter = panel.getByLabel("Find a tool");
  await panel.locator('select[name="tool"]:enabled').waitFor();
  await filter.fill("no such tool");
  await text(panel, "No matching tools.").waitFor();
  assert.equal(await button(panel, "Authorize").isEnabled(), false);
  await filter.fill("");
  assert.equal(await button(panel, "Authorize").isEnabled(), true);
}, linked);
scenario("64-empty-inbox", "Needs attention has a readable empty state", async (page) => {
  const panel = await sheet(page, /^Needs attention/, "Needs attention");
  await text(panel, "Nothing needs your attention.").waitFor();
});
scenario("65-draft-during-send", "A slow send does not erase a newer draft after switching Bots", async (page) => {
  const received = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route("**/api/conversations/*/dispatch", async (route) => {
    received.resolve();
    await release.promise;
    await route.continue();
  }, { times: 1 });
  await send(page, "First message in flight");
  await received.promise;
  try {
    await message(page).fill("Draft typed while sending");
    await select(page, "Quill");
  } finally {
    const response = page.waitForResponse((result) => result.url().endsWith("/dispatch"));
    release.resolve();
    assert((await response).ok());
  }
  await select(page, "Atlas");
  await text(page, "Completed: First message in flight").waitFor();
  await expectValue(message(page), "Draft typed while sending");
});

scenario("66-mobile-connector", "App search and its empty-state guidance fit a narrow viewport", async (page) => {
  await button(page, "Open navigation").click();
  const panel = await sheet(page, "Connected apps");
  const filter = panel.getByLabel("Find an app");
  const select = panel.getByLabel("Connect an app");
  const filterBox = await filter.boundingBox();
  const selectBox = await select.boundingBox();
  assert(selectBox.y >= filterBox.y + filterBox.height);
  await filter.fill("unknown connector");
  await text(panel, "No matching apps.").waitFor();
  assert.equal(await panel.locator(".sheet-body").evaluate((node) => node.scrollWidth <= node.clientWidth + 1), true);
}, { ...linked, ...narrow });

scenario("67-accounts-before-catalog", "Slow app catalog never blocks connected accounts", async (page, { accessKey }) => {
  const release = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let calls = 0;
  await page.route("**/api/connectors", async (route) => {
    calls++;
    entered.resolve();
    await release.promise;
    await route.continue();
  });
  await submitLogin(page, accessKey);
  await entered.promise;
  let panel;
  try {
    panel = await sheet(page, "Connected apps");
    await button(panel, "Disconnect account").waitFor();
    await text(panel, "Loading the Composio app catalog…").waitFor();
    await panel.getByLabel("Find an app").fill("git");
  } finally { release.resolve(); }
  await panel.locator('select[name="toolkit"]:enabled').waitFor();
  await expectValue(panel.getByLabel("Connect an app"), "github");
  await button(panel, "Close").click();
  panel = await sheet(page, "Connected apps");
  await panel.locator('select[name="toolkit"]:enabled').waitFor();
  assert.equal(calls, 1);
}, { ...linked, ...signIn });

scenario("68-tools-on-demand", "An account only fetches available tools after opening tool access", async (page) => {
  let requests = 0;
  await page.route("**/api/connections/*/tools", (route) => {
    requests++;
    return route.continue();
  });
  const panel = await sheet(page, "Connected apps");
  await button(panel, "Disconnect account").waitFor();
  await panel.locator('select[name="toolkit"]:enabled').waitFor();
  assert.equal(requests, 0);
  await text(panel, "Grant Bot tool access").click();
  await panel.locator('select[name="tool"]:enabled').waitFor();
  assert.equal(requests, 1);
}, linked);

scenario("69-catalog-failure-isolated", "A catalog error leaves existing accounts usable and offers retry", async (page, { accessKey }) => {
  const release = Promise.withResolvers();
  await page.route("**/api/connectors", async (route) => {
    await release.promise;
    await route.fulfill({ status: 502, json: { error: "connector_catalog_unavailable" } });
  }, { times: 1 });
  await submitLogin(page, accessKey);
  let panel;
  try {
    panel = await sheet(page, "Connected apps");
    await button(panel, "Disconnect account").waitFor();
  } finally { release.resolve(); }
  await button(panel, "Retry loading apps").click();
  await panel.locator('select[name="toolkit"]:enabled').waitFor();
}, { ...linked, ...signIn });

scenario("70-catalog-background-refresh", "Cached apps stay searchable until a fresh catalog updates the open sheet", async (page, { accessKey }) => {
  const release = Promise.withResolvers();
  await page.route("**/api/connectors?fresh=1", async (route) => {
    await release.promise;
    await route.fulfill({ json: [
      { slug: "github", name: "GitHub", tools: [], triggers: [] },
      { slug: "gmail", name: "Gmail", tools: [], triggers: [] },
      { slug: "slack", name: "Slack", tools: [], triggers: [] },
    ] });
  });
  await submitLogin(page, accessKey);
  const panel = await sheet(page, "Connected apps");
  const filter = panel.getByLabel("Find an app");
  const toolkits = panel.locator('select[name="toolkit"]');
  try {
    await panel.locator('select[name="toolkit"]:enabled').waitFor();
    await filter.fill("git");
    await expectValue(toolkits, "github");
    assert.equal(await toolkits.getByRole("option", { name: "Slack" }).count(), 0);
  } finally { release.resolve(); }
  await expectValue(filter, "git");
  await filter.fill("slack");
  await toolkits.getByRole("option", { name: "Slack" }).waitFor({ state: "attached" });
  await expectValue(toolkits, "slack");
}, { ...linked, ...signIn });
scenario("71-navigation-search", "Navigation search filters Bots and groups and Enter opens one match", async (page) => {
  const search = page.getByRole("searchbox", { name: "Find a Bot or group" });
  await search.fill("editorial");
  await button(page, "Atlas").waitFor({ state: "hidden" });
  await search.press("Enter");
  await heading(page, "Editorial team").waitFor();
  await search.fill("");
  await button(page, "Atlas").waitFor();
}, group);
scenario("72-navigation-empty", "Navigation search provides an empty state and can be cleared", async (page) => {
  const search = page.getByRole("searchbox", { name: "Find a Bot or group" });
  await search.fill("no match");
  await text(page, "No matching Bots or groups.").waitFor();
  await search.fill("");
  await button(page, "Quill").waitFor();
  await text(page, "No matching Bots or groups.").waitFor({ state: "hidden" });
});
scenario("73-mobile-drawer-focus", "The mobile drawer closes on Escape and restores keyboard focus", async (page) => {
  const toggle = button(page, "Open navigation");
  await toggle.click();
  await button(page, "Close menu").waitFor();
  assert.equal(await page.locator("#workspace").evaluate((node) => node.inert), true);
  await page.keyboard.press("Escape");
  await button(page, "Close menu").waitFor({ state: "hidden" });
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.equal(await toggle.evaluate((node) => document.activeElement === node), true);
}, narrow);
scenario("74-mobile-long-title", "Long titles and history controls fit a 320px chat", async (page, { sdk, atlas }) => {
  const title = "Editorial research and publishing assistant";
  await sdk.updateBot(atlas.id, { name: title });
  await savedTurn(sdk, atlas, "First conversation");
  await savedTurn(sdk, atlas, "Second conversation");
  await page.reload();
  await heading(page, title).waitFor();
  const history = page.getByLabel("Private chat history");
  await history.waitFor();
  assert(!((await history.textContent()).includes("Private chat ·")));
  const pickerBox = await history.boundingBox();
  const newChatBox = await button(page, "New conversation").boundingBox();
  assert(newChatBox.y >= pickerBox.y + pickerBox.height);
  assert.equal(await page.locator(".workspace-heading").evaluate((node) => node.scrollWidth <= node.clientWidth + 1), true);
  const composer = await page.locator("#composer").boundingBox();
  assert(composer.x >= 0 && composer.x + composer.width <= 320);
}, { viewport: { width: 320, height: 780 }, screenshot: true });
scenario("75-visual-desktop", "Desktop conversation keeps message and composer columns aligned", async (page) => {
  await send(page, "Review the editorial plan and list the decisions for the next meeting.");
  await text(page, "Completed: Review the editorial plan and list the decisions for the next meeting.").waitFor();
  await send(page, "Ask a choice");
  await page.getByRole("region", { name: "Your answer is needed" }).waitFor();
  // SSE can replace the log between two Playwright calls. Measure the same rendered layout.
  const layout = await page.waitForFunction(() => {
    const log = document.querySelector(".log-inner")?.getBoundingClientRect();
    const composer = document.querySelector("#composer")?.getBoundingClientRect();
    if (log?.width && composer?.width) return [log.x - composer.x, log.width - composer.width];
  });
  const [offset, widthDifference] = await layout.jsonValue();
  assert(Math.abs(offset) <= 2 && Math.abs(widthDifference) <= 2);
}, { viewport: { width: 1320, height: 900 }, screenshot: true });
scenario("76-visual-connected-apps", "Connected apps shows accounts and a readable catalog without clipping", async (page) => {
  const panel = await sheet(page, "Connected apps");
  await button(panel, "Disconnect account").waitFor();
  await panel.locator('select[name="toolkit"]:enabled').waitFor();
  assert.equal(await panel.locator(".sheet-body").evaluate((node) => node.scrollWidth <= node.clientWidth + 1), true);
}, { ...linked, screenshot: true });

scenario("77-settings-tabs", "Settings keeps an edited draft while switching tabs with the keyboard", async (page) => {
  const settings = await setting(page);
  const name = settings.getByLabel("Display name");
  await name.fill("Draft display name");
  await tab(settings, "Profile").focus();
  await page.keyboard.press("ArrowRight");
  await settings.getByLabel("Find a tool").waitFor();
  assert.equal(await tab(settings, "Tools").getAttribute("aria-selected"), "true");
  assert.equal(await tab(settings, "Tools").evaluate((node) => node === document.activeElement), true);
  await tab(settings, "Profile").click();
  await expectValue(name, "Draft display name");
}, { ...narrow, screenshot: true });

scenario("78-tool-search", "Bot settings shows a clear no-results state and filters tools", async (page) => {
  const settings = await setting(page);
  await tab(settings, "Tools").click();
  const search = settings.getByLabel("Find a tool");
  await search.fill("no such tool");
  await text(settings, "No matching tools.").waitFor();
  await search.fill("ask the user");
  await settings.getByRole("checkbox", { name: /Ask the user/ }).waitFor();
  assert.equal(await settings.getByRole("checkbox", { name: /Get UTC time/ }).count(), 0);
}, { ...narrow, screenshot: true });

scenario("79-automation-tabs", "A schedule draft survives switching to Webhooks and back", async (page) => {
  await button(page, "Open navigation").click();
  const panel = await sheet(page, "Automations");
  await text(panel, "New schedule").click();
  const field = panel.locator("#new-schedule").getByLabel("Name", { exact: true });
  await field.fill("Pending editorial reminder");
  await tab(panel, "Webhooks").click();
  await text(panel, "New Webhook").waitFor();
  await tab(panel, "Schedules").click();
  await expectValue(field, "Pending editorial reminder");
  assert.equal(await panel.locator(".sheet-body").evaluate((node) => node.scrollWidth <= node.clientWidth + 1), true);
}, { viewport: { width: 320, height: 780 }, screenshot: true });

scenario("80-members-layout", "The roster and add-member controls stay readable at 320px", async (page) => {
  await button(page, "Open navigation").click();
  await select(page, "Editorial team");
  const panel = await sheet(page, /^Members/, "Group members");
  await panel.getByRole("heading", { name: "Add members" }).waitFor();
  await button(panel, "Remove Atlas").waitFor();
  assert.equal(await panel.locator(".sheet-body").evaluate((node) => node.scrollWidth <= node.clientWidth + 1), true);
}, { ...members, viewport: { width: 320, height: 780 }, screenshot: true });
scenario("81-standalone-task-panel", "A standalone task separates the request, approval and result", async (page, { sdk, atlas }) => {
  await sdk.createRun(atlas.id, "Ask a choice", randomUUID());
  await button(page, /Needs attention.*1/).click();
  const inbox = dialog(page, "Needs attention");
  await button(inbox, "Open task").click();
  const detail = dialog(page, "Atlas");
  await detail.getByRole("heading", { name: "Request" }).waitFor();
  await button(detail, "Markdown").click();
  await detail.getByRole("heading", { name: "Result" }).waitFor();
  await text(detail, /Tool result: .*Markdown/).waitFor();
  assert.equal(await detail.locator(".sheet-body").evaluate((node) => node.scrollWidth <= node.clientWidth + 1), true);
}, { screenshot: true });

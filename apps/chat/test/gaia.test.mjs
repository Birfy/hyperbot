import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { recordedContext } from "../../../tests/support/browser-recording.mjs";
import { browserGaia, startGaiaBrowser } from "../../../tests/support/gaia-browser.mjs";
import { checkInvoice, documentation, python3Pathlib } from "../../../tests/support/gaia-fixtures.mjs";

async function openChat(t, { address, accessKey, directory }) {
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined, headless: true });
  const id = t.name.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-");
  const recording = await recordedContext(browser, id, { viewport: { width: 1100, height: 900 } });
  t.after(async () => { try { await recording.close(); } finally { await browser.close(); } });
  const { context } = recording;
  const page = await context.newPage();
  await page.goto(address);
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  const chat = (name) => page.getByRole("heading", { name, exact: true, level: 1 });
  async function select(name) {
    const target = page.getByRole("button", { name, exact: true });
    await target.click();
    await chat(name).waitFor();
  }
  async function send(prompt, file) {
    if (file) {
      const chooser = page.waitForEvent("filechooser");
      await page.getByRole("button", { name: "Attach files" }).click();
      await (await chooser).setFiles([join(directory, file)]);
      await page.getByRole("button", { name: `Remove reference ${file}` }).waitFor();
    }
    await page.getByRole("textbox", { name: "Message" }).fill(prompt);
    await page.getByRole("button", { name: /^Send/ }).click();
  }

  return { page, select, send };
}

test("Chromium GAIA fixtures cover code, search and cross-source synthesis", { timeout: 65_000 }, async (t) => {
  const liveSearch = process.env.HYPERBOT_GAIA_LIVE_BROWSER_SEARCH === "1";
  const setup = await startGaiaBrowser(t, { liveSearch });
  const { page, select, send } = await openChat(t, setup);
  const { reference } = setup;
  await select("Code exercise");
  await send(browserGaia.code, "invoice-rules.txt");
  await page.getByRole("region", { name: "Approval required" }).getByRole("button", { name: "Allow once" }).click();
  await page.getByRole("button", { name: "Preview invoice.js" }).click();
  const preview = page.getByRole("dialog", { name: "invoice.js" });
  const source = preview.getByText(/^function totalInCents/);
  await source.waitFor();
  checkInvoice(await source.textContent());
  await preview.getByRole("button", { name: "Close" }).click();

  await select("Web lookup");
  await send(liveSearch ? browserGaia.webLive : browserGaia.web);
  if (liveSearch) {
    const reply = page.getByText(/^encoding\s+https:\/\/docs\.python\.org\//);
    try { await reply.waitFor({ timeout: 18_000 }); }
    catch (error) {
      t.diagnostic(JSON.stringify(await page.locator(".line.answer .message-text").allTextContents()));
      throw error;
    }
    const source = (await reply.textContent()).trim().split(/\s+/).at(-1);
    assert.match(source, python3Pathlib);
    const sourcePage = await page.context().newPage();
    await sourcePage.goto(source, { waitUntil: "domcontentloaded" });
    const signature = sourcePage.locator('[id="pathlib.Path.read_text"]');
    await signature.waitFor();
    assert.match(await signature.textContent(), /encoding/);
    await sourcePage.close();
  } else {
    await page.getByText(`encoding\n${documentation}`, { exact: true }).waitFor();
  }

  if (!liveSearch) {
    await select("Web no match");
    await send(browserGaia.webEmpty);
    await page.getByText("No matching Python documentation found.", { exact: true }).waitFor();
  }

  await select("Mail lookup");
  await send(browserGaia.mail);
  await page.getByText(reference, { exact: true }).waitFor();

  await select("Mail and file");
  await send(browserGaia.joined, "catalog.txt");
  await page.getByText(`${reference} | GBP 90.00`, { exact: true }).waitFor();
});

test("Composio Gmail in Chromium requires a verified callback and an explicit one-shot search", { timeout: 65_000 }, async (t) => {
  const setup = await startGaiaBrowser(t, { seedMailbox: false });
  const { page, select, send } = await openChat(t, setup);
  const { client, approveFixtureConnection, mailCalls } = setup;
  await select("Gmail authorization");
  await send(browserGaia.gmail);
  const card = page.getByRole("region", { name: "Gmail search request" });
  await card.getByText('from:ops@example.org subject:"Orchid order confirmed"', { exact: true }).waitFor();
  const action = (await client.listActions())[0];
  await assert.rejects(client.resolveAction(action.id, { decision: "answer", text: "forged mail" }), { status: 400 });
  await assert.rejects(client.resolveAction(action.id, { decision: "search_gmail", connectionId: crypto.randomUUID() }), { status: 404 });
  await card.getByRole("button", { name: "Review Gmail access" }).click();
  const dialog = page.getByRole("dialog", { name: "Gmail through Composio" });
  await dialog.getByRole("button", { name: "Connect Gmail" }).click();
  const consent = dialog.getByRole("link", { name: "Open Gmail authorization" });
  await consent.waitFor();
  assert.equal(await consent.getAttribute("href"), "https://example.org/mail-consent");
  assert.equal(await approveFixtureConnection({ valid: false }), 400);
  await dialog.getByRole("button", { name: "Refresh after authorizing" }).click();
  await consent.waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Search once" }).count(), 0);
  await assert.rejects(readFile(mailCalls), { code: "ENOENT" });
  assert.equal(await approveFixtureConnection(), 200);
  await dialog.getByRole("button", { name: "Refresh after authorizing" }).click();
  const search = dialog.getByRole("button", { name: "Search once" });
  await search.waitFor();
  await assert.rejects(readFile(mailCalls), { code: "ENOENT" });
  await search.click();
  await page.getByText(setup.reference, { exact: true }).waitFor();
  assert.deepEqual((await readFile(mailCalls, "utf8")).trim().split("\n").map(JSON.parse), [{
    slug: "GMAIL_FETCH_EMAILS", input: { query: 'from:ops@example.org subject:"Orchid order confirmed"', max_results: 5 },
  }]);
  const [connection] = await client.listConnections();
  assert.deepEqual(await client.listConnectionGrants(connection.id), []);
  await assert.rejects(client.resolveAction(action.id, { decision: "search_gmail", connectionId: connection.id }), { status: 409 });
});

test("Composio Gmail decline resumes the original conversation without reading mail", { timeout: 45_000 }, async (t) => {
  const setup = await startGaiaBrowser(t, { seedMailbox: false });
  const { page, select, send } = await openChat(t, setup);
  await select("Gmail authorization");
  await send('GAIA-GMAIL. subject:"unshared mail"');
  await page.getByRole("region", { name: "Gmail search request" }).getByRole("button", { name: "Decline" }).click();
  await page.getByText("The user declined this Gmail search.", { exact: true }).waitFor();
  assert.deepEqual(await setup.client.listConnections(), []);
  await assert.rejects(readFile(setup.mailCalls), { code: "ENOENT" });
});

test("Composio Gmail reuses an existing account and reports an empty search", { timeout: 45_000 }, async (t) => {
  const userId = "preauthorized-gmail-fixture";
  const setup = await startGaiaBrowser(t, { existingGmailAccount: { userId, authConfigId: "gaia-gmail", remoteId: `gaia-mail-${userId}` } });
  const { page, select, send } = await openChat(t, setup);
  await select("Gmail authorization");
  await send('GAIA-GMAIL. subject:"no such message"');
  await page.getByRole("button", { name: "Review Gmail access" }).click();
  const dialog = page.getByRole("dialog", { name: "Gmail through Composio" });
  await dialog.getByRole("combobox", { name: "Gmail account" }).waitFor();
  assert.equal(await dialog.getByRole("link", { name: "Open Gmail authorization" }).count(), 0);
  await dialog.getByRole("button", { name: "Search once" }).click();
  await page.getByText("No requested verification code was returned by Gmail.", { exact: true }).waitFor();
});

const existingGmailDatabase = process.env.HYPERBOT_GAIA_LIVE_GMAIL_DB;
const requireLiveGmail = process.env.HYPERBOT_REQUIRE_GMAIL_LIVE_E2E === "1";
const liveGmailOnRunner = requireLiveGmail || process.env.HYPERBOT_GMAIL_LIVE_E2E === "1";
const gmailAccount = {
  userId: process.env.HYPERBOT_COMPOSIO_GMAIL_TEST_USER_ID?.trim(),
  authConfigId: process.env.HYPERBOT_COMPOSIO_GMAIL_TEST_AUTH_CONFIG_ID?.trim(),
  remoteId: process.env.HYPERBOT_COMPOSIO_GMAIL_TEST_ACCOUNT_ID?.trim(),
};
const readyForLiveGmail = process.env.HYPERBOT_COMPOSIO_API_KEY?.trim() && Object.values(gmailAccount).every(Boolean);
const liveGmailUnavailable = "Needs a preauthorized Composio Gmail test mailbox and project credential";
const liveGmailSkip = existingGmailDatabase || requireLiveGmail || (liveGmailOnRunner && readyForLiveGmail) ? false
  : liveGmailOnRunner ? liveGmailUnavailable : true;

test("Live Gmail reads through the consented account and resumes the same conversation", {
  timeout: 115_000, skip: liveGmailSkip,
}, async (t) => {
  assert(existingGmailDatabase || readyForLiveGmail, liveGmailUnavailable);
  const setup = await startGaiaBrowser(t, { liveMail: true, seedMailbox: false, existingGmailDatabase,
    existingGmailAccount: existingGmailDatabase ? undefined : gmailAccount });
  assert((await setup.client.connectorToolkits()).some(({ slug }) => slug === "gmail"), "Gmail is absent from the connector catalog");
  const { page, select, send } = await openChat(t, setup);
  await select("Gmail authorization");
  async function lookup(subject, expected) {
    await send(`GAIA-GMAIL. subject:"${subject}"`);
    const previousConversation = new URL(page.url()).hash;
    await page.getByRole("button", { name: "Review Gmail access" }).click();
    const dialog = page.getByRole("dialog", { name: "Gmail through Composio" });
    await dialog.getByRole("combobox", { name: "Gmail account" }).waitFor();
    await dialog.getByRole("button", { name: "Search once" }).click();
    const result = page.getByText(expected, { exact: true });
    await result.waitFor({ timeout: 25_000 });
    assert.equal(new URL(page.url()).hash, previousConversation);
    await page.reload();
    await result.waitFor();
    assert.equal(new URL(page.url()).hash, previousConversation);
  }
  const match = process.env.HYPERBOT_GAIA_LIVE_GMAIL_MATCH === "1";
  if (liveGmailOnRunner || match) await lookup("Hyperbot Gmail acceptance", /^HYPERBOT-CHECK-[A-Z0-9]+$/);
  if (liveGmailOnRunner) await page.getByRole("button", { name: "New conversation", exact: true }).click();
  if (liveGmailOnRunner || !match) await lookup(`hyperbot-no-match-${crypto.randomUUID()}`, "Gmail returned no matching messages.");
});
